/**
 * Verify a Neon Auth (Managed Better Auth) token and read the identity out of it.
 *
 * Neon Auth proves WHO someone is. It does not carry anything about what they may
 * do here: its token is EdDSA-signed, lasts 15 minutes and supports no custom
 * claims, so `tenantId` cannot ride in it and it cannot serve as this API's
 * session. The exchange route verifies it once and then issues this product's own
 * tenant token, which is what every other route expects.
 *
 * `jose` rather than `jsonwebtoken`: this needs remote JWKS fetching with caching
 * and key rotation, plus Ed25519. Hand-rolling key discovery for a security
 * boundary is not a saving.
 */
import { createRemoteJWKSet, jwtVerify, errors as joseErrors } from "jose";
import { env } from "../config.js";
import { createDomainErrorClass } from "../database/errors.js";
import { logger } from "../logger.js";

export const NeonIdentityError = createDomainErrorClass<
  "unauthorized" | "bad_request" | "internal" | "service_unavailable"
>("NeonIdentityError");
export type NeonIdentityError = InstanceType<typeof NeonIdentityError>;

/** What a verified Neon token tells us about the person holding it. */
export interface NeonIdentity {
  /** The `sub` claim. Stored in `users.auth_subject`; never used as `users.id`. */
  subject: string;
  email: string;
  /** Whether Neon has confirmed the address. Gates account linking — see below. */
  emailVerified: boolean;
  /** The display name given at sign-up, when there is one. */
  name?: string;
}

/**
 * Built once and reused: `createRemoteJWKSet` caches the key set and refetches
 * only when it sees an unknown `kid`, so this does not add a network round trip
 * per sign-in. Lazy, because `env` is not readable at module load.
 */
let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
function keySet(): ReturnType<typeof createRemoteJWKSet> {
  jwks ??= createRemoteJWKSet(new URL(requireAuthUrl("NEON_AUTH_JWKS_URL")), {
    // A sign-in should fail fast and retryably rather than hang on key discovery.
    timeoutDuration: 5_000,
  });
  return jwks;
}

/**
 * Neon Auth is optional configuration, so a deployment without it must not fail at
 * startup — only this one route is unavailable. `service_unavailable` rather than
 * `internal`: nothing is broken, the feature is simply not configured here.
 */
function requireAuthUrl(name: "NEON_AUTH_BASE_URL" | "NEON_AUTH_JWKS_URL"): string {
  const value = env[name];
  if (!value) {
    throw new NeonIdentityError(
      "Sign-in with Neon is not configured on this server.",
      "service_unavailable",
    );
  }
  return value;
}

/** Whether this deployment can verify Neon Auth tokens at all. */
export function isNeonAuthConfigured(): boolean {
  return Boolean(env.NEON_AUTH_BASE_URL && env.NEON_AUTH_JWKS_URL);
}

/** Visible for tests: forces the next verification to rebuild the key set. */
export function resetNeonKeySet(): void {
  jwks = null;
}

/**
 * The issuer and audience Neon Auth puts in its tokens: the ORIGIN of the auth
 * server, without the `/<database>/auth` path.
 *
 * `NEON_AUTH_BASE_URL` carries that path (`https://ep-….neonauth.….aws.neon.tech
 * /neondb/auth`) while `iss` and `aud` are the bare origin. Verified against a
 * real token — comparing against the full base URL fails with
 * `unexpected "iss" claim value`.
 *
 * Checking it is what stops a token minted by a DIFFERENT Neon branch from being
 * accepted here: each branch has its own `ep-…neonauth…` host. Without it, the
 * signature check alone would accept any issuer whose JWKS this process fetched.
 */
function expectedOrigin(): string {
  return new URL(requireAuthUrl("NEON_AUTH_BASE_URL")).origin;
}

function claimString(claims: Record<string, unknown>, key: string): string | undefined {
  const value = claims[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Verify the token and return the identity it asserts.
 *
 * Throws `unauthorized` for anything wrong with the token itself, and
 * `service_unavailable` when the key set cannot be reached — a Neon outage must
 * not read as "your credentials are bad", which is the same distinction the
 * permission resolver makes.
 */
export async function verifyNeonToken(token: string): Promise<NeonIdentity> {
  if (!token || token.split(".").length !== 3) {
    throw new NeonIdentityError("Malformed sign-in token", "unauthorized");
  }

  let claims: Record<string, unknown>;
  try {
    const origin = expectedOrigin();
    const result = await jwtVerify(token, keySet(), {
      issuer: origin,
      // Neon Auth sets `aud` to the same origin. Checking both costs nothing and
      // rejects a token minted for a different audience by the same issuer.
      audience: origin,
      algorithms: ["EdDSA"],
      // Neon Auth tokens last 15 minutes; a little skew covers clock drift
      // between their signer and this process without widening that window.
      clockTolerance: 30,
    });
    claims = result.payload as Record<string, unknown>;
  } catch (err) {
    if (
      err instanceof joseErrors.JWKSNoMatchingKey ||
      err instanceof joseErrors.JWKSMultipleMatchingKeys ||
      err instanceof joseErrors.JWKSTimeout
    ) {
      logger.error({ err: (err as Error).message }, "[auth] could not reach the Neon Auth key set");
      throw new NeonIdentityError(
        "Could not verify the sign-in with Neon. Try again in a moment.",
        "service_unavailable",
        err,
      );
    }
    // Everything else — bad signature, expired, wrong issuer — is the caller's
    // token being unacceptable. The reason is logged, never returned: it would
    // tell someone probing exactly which part of their forgery to fix.
    logger.warn({ err: (err as Error).message }, "[auth] rejected a Neon Auth token");
    throw new NeonIdentityError("This sign-in is not valid. Sign in again.", "unauthorized", err);
  }

  const subject = claimString(claims, "sub");
  const email = claimString(claims, "email");
  if (!subject || !email) {
    throw new NeonIdentityError("The sign-in token carries no account", "unauthorized");
  }

  return {
    subject,
    email: email.toLowerCase(),
    emailVerified: claims.emailVerified === true,
    name: claimString(claims, "name"),
  };
}
