
/**
 * Authentication for the ChatGPT REST API.
 * Uses a dedicated bearer token stored as a Worker secret.
 */

export async function authenticate(
  request: Request,
  env: Env,
): Promise<Response | null> {
  const headers = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };

  if (!env.GPT_API_KEY) {
    return Response.json(
      { error: "Service unavailable" },
      { status: 503, headers },
    );
  }

  const authorization =
    request.headers.get("Authorization");

  if (!authorization?.startsWith("Bearer ")) {
    return Response.json(
      { error: "Unauthorized" },
      { status: 401, headers },
    );
  }

  const supplied = authorization.slice(7);

  if (supplied.length === 0) {
    return Response.json(
      { error: "Unauthorized" },
      { status: 401, headers },
    );
  }

  const encoder = new TextEncoder();

  const [actual, expected] = await Promise.all([
    crypto.subtle.digest(
      "SHA-256",
      encoder.encode(supplied),
    ),
    crypto.subtle.digest(
      "SHA-256",
      encoder.encode(env.GPT_API_KEY),
    ),
  ]);

  const a = new Uint8Array(actual);
  const b = new Uint8Array(expected);

  // SHA-256 must produce exactly 32 bytes.
  if (a.length !== 32 || b.length !== 32) {
    return Response.json(
      { error: "Service unavailable" },
      { status: 503, headers },
    );
  }

  let difference = 0;

  for (let i = 0; i < a.length; i++) {
    difference |= a[i]! ^ b[i]!;
  }

  if (difference !== 0) {
    return Response.json(
      { error: "Unauthorized" },
      { status: 401, headers },
    );
  }

  return null;
}
