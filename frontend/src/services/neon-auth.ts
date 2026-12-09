/**
 * Neon Auth — the FIRST factor only.
 *
 * Neon Auth proves who someone is. It does not issue this app's session: its
 * token is EdDSA, lasts 15 minutes and carries no custom claims, so it cannot
 * hold the `tenantId` every API call needs. After a successful sign-in the token
 * goes to `POST /auth/neon/exchange` once and is then dropped; the tenant token
 * that comes back is what `services/session.ts` stores and what every request
 * sends.
 *
 * Email codes only, deliberately. A password here would be a second credential
 * Neon owns and this product cannot see, reset or audit — and mixing the two is
 * actively unsafe: Better Auth calls `revokeUnprovenAccountAccess` when an
 * account with an unverified address signs in by code, which silently deletes
 * the password that account just set.
 *
 * That discard is deliberate. Our second factor gates the tenant token, and Neon
 * Auth has no MFA of its own — so a Neon session kept around after the exchange
 * would be a credential that only ever passed one factor. Nothing here persists
 * or re-reads it.
 *
 * The SDK is loaded on demand, because it is only needed on the sign-in and
 * sign-up screens and the app's first paint should not pay for it.
 */

/**
 * The methods this app calls, named for what they do here.
 *
 * A facade rather than the raw client, for a specific reason: `@neon/auth`'s
 * client is a Proxy that forwards any property, so `emailOtp.sendVerificationOtp`
 * and `token` work at runtime — verified against the live auth server — while the
 * published types model only the core plugins and do not declare them. Reaching
 * through the proxy therefore needs a cast, and doing it here means ONE cast with
 * one explanation instead of an untyped call in every page.
 *
 * If a call shape ever changes, it breaks in this file rather than silently on
 * the sign-in screen.
 */
interface NeonAuthClient {
  signIn: {
    /**
     * `name` is used only when this address has no account yet. Neon Auth
     * registers it on the spot (Better Auth's `disableSignUp` defaults to
     * false), which is what makes the one-step sign-up work without a password.
     */
    emailOtp(input: { email: string; otp: string; name?: string }): Promise<unknown>;
  };
  emailOtp: {
    sendVerificationOtp(input: { email: string; type: "sign-in" }): Promise<unknown>;
  };
  token(): Promise<unknown>;
}

let clientPromise: Promise<NeonAuthClient> | null = null;

/**
 * The auth server URL.
 *
 * `VITE_NEON_AUTH_URL` at build time is the normal case. The fallback asks the
 * backend (`GET /auth/neon/config`), which already knows it from
 * `NEON_AUTH_BASE_URL` — so a deployment does not need the same value in two
 * places, and the sign-in page still works when only the server was configured.
 */
async function resolveBaseUrl(): Promise<string> {
  const fromBuild = import.meta.env.VITE_NEON_AUTH_URL as string | undefined;
  if (fromBuild) return fromBuild;

  const { authApi } = await import("./api");
  const config = await authApi.neonConfig();
  if (!config.enabled || !config.baseUrl) {
    throw new Error("Sign-in with Neon is not configured on this server.");
  }
  return config.baseUrl;
}

async function getClient(): Promise<NeonAuthClient> {
  clientPromise ??= (async () => {
    // No adapter argument, so this is `BetterAuthVanillaAdapter()` — the default.
    // The React adapter exists for `useSession()` hooks, which nothing here uses:
    // these pages call the methods imperatively on submit.
    const [{ createAuthClient }, baseUrl] = await Promise.all([
      import("@neon/auth"),
      resolveBaseUrl(),
    ]);
    return createAuthClient(baseUrl) as unknown as NeonAuthClient;
  })();
  return clientPromise;
}

/**
 * The JWT the exchange endpoint needs.
 *
 * Read defensively because this adapter resolves with `data` and throws on
 * failure, while the Supabase-compatible one returns `{ data, error }`; handling
 * both costs nothing and survives a change of adapter.
 */
async function currentToken(client: NeonAuthClient): Promise<string> {
  const result = (await client.token()) as { data?: { token?: string }; token?: string } | null;
  const token = result?.data?.token ?? result?.token;
  if (!token) {
    throw new Error("Signed in with Neon, but no token came back. Try again.");
  }
  return token;
}

/**
 * Email a one-time code.
 *
 * Neon Auth delivers it, so this app needs no mail provider for sign-in. In
 * development that is Neon's shared SMTP; production needs custom SMTP
 * configured on the Neon side.
 */
export async function sendEmailCode(email: string): Promise<void> {
  const client = await getClient();
  await client.emailOtp.sendVerificationOtp({ email, type: "sign-in" });
}

/**
 * Verify an emailed code and return the token to exchange.
 *
 * This is the only way in. There is no password anywhere in this product: an
 * emailed code is the first factor and our own TOTP is the second, so nothing
 * here can be phished or reused, and Neon holds no credential that could drift
 * out of step with the account. Pass `name` on sign-up so the display name
 * survives the registration Neon performs for an unknown address.
 *
 * Failures throw: this adapter rejects rather than returning an error object, and
 * the callers' own try/catch turns that into the message on screen.
 */
export async function signInWithEmailCode(
  email: string,
  code: string,
  name?: string,
): Promise<string> {
  const client = await getClient();
  await client.signIn.emailOtp({ email, otp: code, name });
  return currentToken(client);
}
