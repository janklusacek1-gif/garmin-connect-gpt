
/**
 * Client for the Garmin Connect Personal API.
 *
 * Security:
 * - HTTPS and trusted Garmin origins only.
 * - Automatic HTTP redirects disabled.
 * - Bounded response sizes.
 * - Sanitized error messages.
 * - Access tokens cached per isolate and in KV.
 */

const BASE_URLS = {
  global: "https://personal.connectapi.garmin.com",
  cn: "https://personal.connectapi.garmin.cn",
} as const;

const TOKEN_PATH =
  "/personalapitoken-service/personal-api/personal-api-key/token";

const REQUEST_TIMEOUT_MS = 20_000;
const TOKEN_EXPIRY_MARGIN_S = 10 * 60;

// Security limits.
const MAX_JSON_BYTES = 5 * 1024 * 1024;
const MAX_BINARY_BYTES = 10 * 1024 * 1024;
const MAX_TOKEN_BYTES = 16 * 1024;

export type QueryValue =
  | string
  | number
  | boolean
  | readonly string[]
  | undefined;

export type Query = Record<string, QueryValue>;

export interface GarminConfig {
  apiKey: string;
  region: string;
  kv: KVNamespace;
  fetch?: typeof fetch;
}

export class GarminApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "GarminApiError";
  }
}

interface CachedToken {
  accessToken: string;
  expiresAt: number;
}

const memoryTokens = new Map<string, CachedToken>();

export class GarminClient {
  readonly baseUrl: string;
  readonly #apiKey: string;
  readonly #kv: KVNamespace;
  readonly #fetch: typeof fetch;

  constructor(config: GarminConfig) {
    if (!config.apiKey) {
      throw new GarminApiError(
        "GARMIN_API_KEY is not configured. Configure the Worker secret.",
        500,
      );
    }

    this.baseUrl =
      config.region === "cn"
        ? BASE_URLS.cn
        : BASE_URLS.global;

    this.#apiKey = config.apiKey;
    this.#kv = config.kv;
    this.#fetch = config.fetch ?? fetch.bind(globalThis);
  }

  /** GET a JSON endpoint. */
  async getJson<T = unknown>(
    path: string,
    query?: Query,
  ): Promise<T | null> {
    const response = await this.#get(
      path,
      query,
      "application/json",
    );

    if (response.status === 204) return null;

    const bytes = await readLimited(
      response,
      MAX_JSON_BYTES,
    );

    const text = new TextDecoder().decode(bytes);

    if (!text.trim()) return null;

    try {
      return JSON.parse(text) as T;
    } catch {
      throw new GarminApiError(
        "Garmin returned an invalid JSON response.",
        502,
      );
    }
  }

  /** GET a binary endpoint, such as a FIT activity file. */
  async getBytes(
    path: string,
    query?: Query,
  ): Promise<Uint8Array> {
    const response = await this.#get(
      path,
      query,
      "*/*",
    );

    return readLimited(response, MAX_BINARY_BYTES);
  }

  /** Construct and validate a trusted Garmin URL. */
  #trustedUrl(path: string): URL {
    if (
      !path.startsWith("/") ||
      path.startsWith("//") ||
      path.includes("\\") ||
      /[\u0000-\u001f\u007f]/.test(path)
    ) {
      throw new GarminApiError(
        "Invalid Garmin API path.",
        400,
      );
    }

    const url = new URL(path, this.baseUrl);

    if (
      url.protocol !== "https:" ||
      url.origin !== this.baseUrl ||
      url.username ||
      url.password ||
      url.hash
    ) {
      throw new GarminApiError(
        "Blocked request to an untrusted Garmin API destination.",
        400,
      );
    }

    return url;
  }

  async #get(
    path: string,
    query: Query | undefined,
    accept: string,
  ): Promise<Response> {
    const url = this.#trustedUrl(path);

    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined) continue;

      if (Array.isArray(value)) {
        value.forEach((item) =>
          url.searchParams.append(key, item),
        );
      } else {
        url.searchParams.set(key, String(value));
      }
    }

    let token = await this.#token();
    let response = await this.#send(url, token, accept);

    // A token can be revoked before its expiry.
    // Refresh it once and retry.
    if (response.status === 401) {
      await discardResponse(response);

      token = await this.#token({
        forceRefresh: true,
      });

      response = await this.#send(url, token, accept);
    }

    if (!response.ok) {
      await discardResponse(response);
      throw toApiError(response.status);
    }

    return response;
  }

  async #send(
    url: URL,
    token: string,
    accept: string,
  ): Promise<Response> {
    if (
      url.protocol !== "https:" ||
      url.origin !== this.baseUrl ||
      url.username ||
      url.password
    ) {
      throw new GarminApiError(
        "Blocked request to an untrusted destination.",
        400,
      );
    }

    try {
      return await this.#fetch(url, {
        method: "GET",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: accept,
        },
        signal: AbortSignal.timeout(
          REQUEST_TIMEOUT_MS,
        ),
      });
    } catch (error) {
      throw networkError(error);
    }
  }

  async #token(
    { forceRefresh = false } = {},
  ): Promise<string> {
    const cacheKey =
      `garmin:token:${await sha256(
        `${this.baseUrl}|${this.#apiKey}`,
      )}`;

    const now = Date.now() / 1000;

    const isFresh = (
      token: CachedToken | null | undefined,
    ): token is CachedToken =>
      !!token &&
      typeof token.accessToken === "string" &&
      token.accessToken.length > 0 &&
      Number.isFinite(token.expiresAt) &&
      token.expiresAt - TOKEN_EXPIRY_MARGIN_S > now;

    if (!forceRefresh) {
      const inMemory = memoryTokens.get(cacheKey);

      if (isFresh(inMemory)) {
        return inMemory.accessToken;
      }

      const stored = await this.#kv.get<CachedToken>(
        cacheKey,
        "json",
      );

      if (isFresh(stored)) {
        memoryTokens.set(cacheKey, stored);
        return stored.accessToken;
      }
    }

    const token = await this.#exchangeKey();

    memoryTokens.set(cacheKey, token);

    const ttl = Math.floor(
      token.expiresAt -
        TOKEN_EXPIRY_MARGIN_S -
        Date.now() / 1000,
    );

    // KV requires a TTL of at least 60 seconds.
    if (ttl >= 60) {
      await this.#kv.put(
        cacheKey,
        JSON.stringify(token),
        { expirationTtl: ttl },
      );
    }

    return token.accessToken;
  }

  async #exchangeKey(): Promise<CachedToken> {
    let response: Response;

    const url = this.#trustedUrl(TOKEN_PATH);

    try {
      response = await this.#fetch(url, {
        method: "POST",
        redirect: "error",
        headers: {
          Authorization: `ApiKey ${this.#apiKey}`,
          Accept: "*/*",
        },
        signal: AbortSignal.timeout(
          REQUEST_TIMEOUT_MS,
        ),
      });
    } catch (error) {
      throw networkError(error);
    }

    if (
      response.status === 401 ||
      response.status === 403
    ) {
      await discardResponse(response);

      throw new GarminApiError(
        "Garmin rejected the Personal API key. Verify its validity and update the GARMIN_API_KEY Worker secret if necessary.",
        response.status,
      );
    }

    if (!response.ok) {
      await discardResponse(response);
      throw toApiError(response.status);
    }

    const bytes = await readLimited(
      response,
      MAX_TOKEN_BYTES,
    );

    const accessToken = parseAccessToken(
      new TextDecoder().decode(bytes),
    );

    return {
      accessToken,
      expiresAt:
        jwtExpiry(accessToken) ??
        Date.now() / 1000 + 3600,
    };
  }
}

/**
 * Read a response with an enforced byte limit.
 * Content-Length is checked first, but the actual
 * streamed response size is always checked as well.
 */
async function readLimited(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const declaredLength =
    response.headers.get("Content-Length");

  if (declaredLength !== null) {
    const length = Number(declaredLength);

    if (
      Number.isFinite(length) &&
      length > maxBytes
    ) {
      await discardResponse(response);

      throw new GarminApiError(
        "Garmin response exceeds the permitted size limit.",
        502,
      );
    }
  }

  if (!response.body) {
    return new Uint8Array(0);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];

  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) break;
      if (!value) continue;

      total += value.byteLength;

      if (total > maxBytes) {
        throw new GarminApiError(
          "Garmin response exceeds the permitted size limit.",
          502,
        );
      }

      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);

    if (error instanceof GarminApiError) {
      throw error;
    }

    throw networkError(error);
  } finally {
    reader.releaseLock();
  }

  const result = new Uint8Array(total);

  let offset = 0;

  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return result;
}

/** Release an unused response without reading its contents. */
async function discardResponse(
  response: Response,
): Promise<void> {
  if (response.body) {
    await response.body.cancel().catch(() => undefined);
  }
}

/** Accept raw tokens and supported JSON token responses. */
function parseAccessToken(body: string): string {
  const trimmed = body.trim();

  let token: unknown = trimmed;

  if (trimmed.startsWith("{")) {
    try {
      const json = JSON.parse(trimmed) as Record<
        string,
        unknown
      >;

      token =
        json.access_token ??
        json.accessToken ??
        json.token;
    } catch {
      throw new GarminApiError(
        "Garmin returned an invalid token response.",
        502,
      );
    }
  } else if (trimmed.startsWith('"')) {
    try {
      token = JSON.parse(trimmed);
    } catch {
      throw new GarminApiError(
        "Garmin returned an invalid token response.",
        502,
      );
    }
  }

  if (
    typeof token !== "string" ||
    token.length === 0 ||
    /[\s\u0000-\u001f\u007f]/.test(token)
  ) {
    throw new GarminApiError(
      "Garmin returned an unexpected access token.",
      502,
    );
  }

  return token;
}

/** Read the token expiry for cache management only. */
function jwtExpiry(
  token: string,
): number | undefined {
  const payload = token.split(".")[1];

  if (!payload) return undefined;

  try {
    const base64 = payload
      .replace(/-/g, "+")
      .replace(/_/g, "/");

    const padded = base64.padEnd(
      Math.ceil(base64.length / 4) * 4,
      "=",
    );

    const json = JSON.parse(atob(padded)) as {
      exp?: unknown;
    };

    return typeof json.exp === "number" &&
      Number.isFinite(json.exp)
      ? json.exp
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Return controlled error messages.
 * Never expose the upstream response body,
 * authorization headers, tokens or request parameters.
 */
function toApiError(status: number): GarminApiError {
  const messages: Record<number, string> = {
    400: "Garmin rejected the request parameters. Check dates, ranges, IDs and filters.",
    401: "Garmin rejected the access token even after renewal.",
    403: "This Garmin account is not allowed to access this resource.",
    404: "Garmin found no matching resource.",
    429: "Garmin is rate limiting requests. Wait and retry later.",
  };

  const message =
    messages[status] ??
    (status >= 500
      ? `Garmin had a server error (HTTP ${status}). Retry later.`
      : `Garmin returned HTTP ${status}.`);

  return new GarminApiError(message, status);
}

/** Convert network failures into sanitized errors. */
function networkError(
  error: unknown,
): GarminApiError {
  const timedOut =
    error instanceof DOMException &&
    (
      error.name === "TimeoutError" ||
      error.name === "AbortError"
    );

  return new GarminApiError(
    timedOut
      ? `Garmin did not respond within ${REQUEST_TIMEOUT_MS / 1000} seconds.`
      : "Could not complete the request to Garmin's Personal API.",
    504,
  );
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );

  return [...new Uint8Array(digest)]
    .map((byte) =>
      byte.toString(16).padStart(2, "0"),
    )
    .join("");
}
