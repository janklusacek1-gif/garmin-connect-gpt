
import {
  OAuthProvider,
  insufficientScope,
  type OAuthResourceContext,
} from "@cloudflare/workers-oauth-provider";

import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";

import {
  SCOPE,
  handleAuthorize,
} from "./auth/authorize";

import {
  SERVER_INFO,
  createServer,
} from "./mcp/server";

import { handleRest } from "./rest/router";

const MCP_ROUTE = "/mcp";
const DAY_S = 86_400;
const RATE_LIMIT_RETRY_S = 60;

/**
 * Minimal interface for Cloudflare
 * Rate Limiting bindings.
 */
interface RateLimiter {
  limit(
    options: { key: string },
  ): Promise<{ success: boolean }>;
}

/**
 * Select the rate limiter for a protected route.
 */
function getRateLimiter(
  pathname: string,
  env: Env,
): RateLimiter | null {
  if (
    pathname === "/api" ||
    pathname.startsWith("/api/")
  ) {
    return env.RATE_LIMIT_REST;
  }

  if (
    pathname === MCP_ROUTE ||
    pathname.startsWith(`${MCP_ROUTE}/`)
  ) {
    return env.RATE_LIMIT_MCP;
  }

  if (
    pathname === "/token" ||
    pathname === "/token/"
  ) {
    return env.RATE_LIMIT_TOKEN;
  }

  if (
    pathname === "/register" ||
    pathname === "/register/"
  ) {
    return env.RATE_LIMIT_REGISTER;
  }

  return null;
}

/**
 * Controlled security response.
 * Never expose internal configuration
 * or exception details.
 */
function securityResponse(
  status: number,
  message: string,
  retryAfter?: number,
): Response {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });

  if (retryAfter !== undefined) {
    headers.set(
      "Retry-After",
      String(retryAfter),
    );
  }

  return Response.json(
    {
      error: message,
    },
    {
      status,
      headers,
    },
  );
}

/**
 * Apply rate limiting before authentication
 * and before any upstream Garmin API request.
 *
 * Use Cloudflare's connecting IP header.
 * Do not use client-controlled forwarding
 * headers or API keys as rate-limit keys.
 */
async function enforceRateLimit(
  request: Request,
  env: Env,
): Promise<Response | null> {
  const pathname = new URL(request.url).pathname;

  try {
    const limiter = getRateLimiter(
      pathname,
      env,
    );

    // Routes without a configured limiter.
    if (limiter === null) {
      return null;
    }

    // Shared fallback bucket if no IP is available.
    const clientIp =
      request.headers.get("CF-Connecting-IP") ??
      "unknown-client";

    const result = await limiter.limit({
      key: clientIp,
    });

    if (!result.success) {
      return securityResponse(
        429,
        "Too many requests. Retry later.",
        RATE_LIMIT_RETRY_S,
      );
    }

    return null;
  } catch {
    // Fail closed if rate limiting is unavailable.
    // Do not log request headers, IPs or exceptions.
    return securityResponse(
      503,
      "Service temporarily unavailable.",
      RATE_LIMIT_RETRY_S,
    );
  }
}

const mcpHandler = createMcpHandler(
  () => createServer(env),
  {
    route: MCP_ROUTE,
  },
);

const apiHandler = {
  fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ) {
    const { auth } =
      ctx as OAuthResourceContext<unknown>;

    if (!auth.scope.includes(SCOPE)) {
      return insufficientScope(
        auth,
        [SCOPE],
      );
    }

    return mcpHandler(
      request,
      env,
      ctx,
    );
  },
};

const defaultHandler = {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ) {
    const url = new URL(request.url);

    if (url.pathname === "/authorize") {
      return handleAuthorize(
        request,
        env,
        ctx,
      );
    }

    if (
      url.pathname === "/" &&
      request.method === "GET"
    ) {
      return Response.json(
        {
          name: SERVER_INFO.title,
          version: SERVER_INFO.version,
          mcp: `${url.origin}${MCP_ROUTE}`,
        },
        {
          headers: {
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        },
      );
    }

    return new Response(
      "Not found",
      {
        status: 404,
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      },
    );
  },
};

const providers =
  new Map<string, OAuthProvider<Env>>();

function providerFor(
  origin: string,
): OAuthProvider<Env> {
  let provider = providers.get(origin);

  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: MCP_ROUTE,

      apiHandler,
      defaultHandler,

      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",

      clientIdMetadataDocumentEnabled: true,

      scopesSupported: [
        SCOPE,
        "offline_access",
      ],

      requiredScopes: [SCOPE],

      resourceMetadata: {
        resource: `${origin}${MCP_ROUTE}`,
        resource_name: SERVER_INFO.title,
      },

      accessTokenTTL: 3600,

      refreshTokenTTL:
        365 * DAY_S,

      refreshTokenIdleTTL:
        30 * DAY_S,
    });

    providers.set(
      origin,
      provider,
    );
  }

  return provider;
}

export default {
  async fetch(
    request,
    env,
    ctx,
  ) {
    const url = new URL(request.url);

    // Security check before authentication.
    const limited = await enforceRateLimit(
      request,
      env,
    );

    if (limited !== null) {
      return limited;
    }

    // REST API for ChatGPT Actions.
    if (url.pathname.startsWith("/api/")) {
      return handleRest(
        request,
        env,
      );
    }

    // OAuth-protected MCP interface.
    return providerFor(url.origin).fetch(
      request,
      env,
      ctx,
    );
  },
} satisfies ExportedHandler<Env>;
