interface Env {
  DOCKIER_ENV: string;
  BRIDGE_TOKEN: string;
}

/**
 * Constant-time check of the bearer token. Both sides are hashed first so the comparison is over
 * equal-length buffers, which `timingSafeEqual` requires and which hides the token's length.
 */
async function tokenMatches(header: string | null, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [given, wanted] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(header ?? "")),
    crypto.subtle.digest("SHA-256", encoder.encode(`Bearer ${expected}`)),
  ]);
  return crypto.subtle.timingSafeEqual(given, wanted);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "GET") {
      return new Response("Method not allowed", { status: 405 });
    }

    // An unset BRIDGE_TOKEN must not turn "Bearer undefined" into a working credential.
    if (!env.BRIDGE_TOKEN || !(await tokenMatches(request.headers.get("Authorization"), env.BRIDGE_TOKEN))) {
      return new Response("Unauthorized", { status: 401 });
    }

    try {
      const record = JSON.parse(env.DOCKIER_ENV) as Record<string, string>;
      return Response.json(record, {
        headers: { "Cache-Control": "no-store" },
      });
    } catch {
      return new Response("Invalid dockier-env secret payload", { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
