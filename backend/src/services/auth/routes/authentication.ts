/**
 * Authentication Routes
 *
 * Handles login, registration, OTP verification, and session endpoints.
 */

import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { getAuth } from "../../../shared/auth/auth.js";
import {
  authMeSchema,
  authSessionSchema,
  membershipSchema,
  registerStartBodySchema,
  registerStartResponseSchema,
} from "../schemas.js";
import { env } from "../../../shared/config.js";
import { emailRateLimit, rateLimit } from "../../../shared/http/rate-limit.js";
import {
  listMembershipsForUser,
  getAuthenticatedUser,
} from "../domain/membership.js";
import { issueEmailCode } from "../domain/email-otp.js";
import { isNeonAuthConfigured, verifyNeonToken } from "../../../shared/auth/neon-identity.js";
import {
  findUserIdByEmail,
  performDemoLogin,
  performPasswordLogin,
  provisionFromNeonIdentity,
  verifyOtpAndProvision,
} from "../domain/registration.js";

/**
 * Both dev logins skip the email code and 2FA, so they need an explicit opt-in. `NODE_ENV !== "production"`
 * was not enough: config.ts defaults NODE_ENV to "development", so a deploy that never set it was open.
 */
function devLoginEnabled(): boolean {
  return env.ENABLE_DEV_LOGIN === "true" && env.NODE_ENV !== "production";
}

export async function registerAuthenticationRoutes(app: FastifyInstance) {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  const authStartLimit = rateLimit({ max: 5, windowMs: 60_000, prefix: "auth-start" });
  const authVerifyLimit = rateLimit({ max: 10, windowMs: 60_000, prefix: "auth-verify" });
  const authLoginLimit = rateLimit({ max: 10, windowMs: 60_000, prefix: "auth-login" });
  const authVerifyEmailLimit = emailRateLimit({ max: 10, windowMs: 15 * 60_000, prefix: "auth-verify-email" });

  // ─── Demo Login ────────────────────────────────────────────────────────────

  typed.post(
    "/auth/demo-login",
    {
      preHandler: authLoginLimit,
      schema: {
        tags: ["auth"],
        summary: "Development-only demo login",
        response: {
          200: z.object({ session: authSessionSchema, memberships: z.array(membershipSchema) }),
        },
      },
    },
    async () => {
      if (!devLoginEnabled()) throw app.httpErrors.forbidden("Demo login is disabled.");
      return performDemoLogin();
    },
  );

  // ─── Password Login ────────────────────────────────────────────────────────

  typed.post(
    "/auth/password/login",
    {
      preHandler: authLoginLimit,
      schema: {
        tags: ["auth"],
        summary: "Password-based login (development)",
        body: z.object({
          email: z.email(),
          password: z.string().min(1).max(200),
        }),
        response: {
          200: z.object({ session: authSessionSchema, memberships: z.array(membershipSchema) }),
        },
      },
    },
    async (request) => {
      if (!devLoginEnabled()) throw app.httpErrors.forbidden("Password login is disabled.");
      return await performPasswordLogin({
        email: request.body.email,
        password: request.body.password,
      });
    },
  );

  // ─── Register Start (OTP) ─────────────────────────────────────────────────

  typed.post(
    "/auth/register/start",
    {
      preHandler: authStartLimit,
      schema: {
        tags: ["auth"],
        summary: "Start signup by emailing a one-time code",
        body: registerStartBodySchema,
        response: { 200: registerStartResponseSchema },
      },
    },
    async (request) => {
      // The name and workspace name are stored with the code, because they are
      // collected here and needed at verify time. They used to live in Supabase's
      // `user_metadata`; there is no such place any more.
      await issueEmailCode({
        email: request.body.email,
        purpose: "sign_up",
        metadata: { displayName: request.body.displayName, tenantName: request.body.tenantName },
      });
      return { success: true as const, message: "Signup started. Check your email for the code." };
    },
  );

  // ─── Passwordless Start ────────────────────────────────────────────────────

  typed.post(
    "/auth/passwordless/start",
    {
      preHandler: authStartLimit,
      schema: {
        tags: ["auth"],
        summary: "Start sign-in by emailing a one-time code",
        body: z.object({ email: z.email() }),
        response: { 200: z.object({ success: z.literal(true), message: z.string() }) },
      },
    },
    async (request) => {
      // An unknown address gets the same answer and no email. Reporting "no such
      // user" here — which the Supabase call it replaces did — turns an
      // unauthenticated endpoint into a way to test whether an address has an
      // account. No code is issued either, so there is nothing to brute force.
      if (await findUserIdByEmail(request.body.email)) {
        await issueEmailCode({ email: request.body.email, purpose: "sign_in" });
      }
      return { success: true as const, message: "If that email has an account, a sign-in code is on its way." };
    },
  );

  // ─── Passwordless Verify ───────────────────────────────────────────────────

  typed.post(
    "/auth/passwordless/verify",
    {
      preHandler: [authVerifyLimit, authVerifyEmailLimit],
      schema: {
        tags: ["auth"],
        summary: "Verify the email code and issue a tenant-scoped API JWT",
        // No `type`: it carried Supabase's "email" | "magiclink" | "signup" and let
        // the caller declare at verify time whether this was a signup. Whether an
        // account may be created now comes from the code itself. Zod strips the
        // field, so a client still sending it keeps working.
        body: z.object({
          email: z.email(),
          token: z.string().min(4).max(100),
          tenantSlug: z.string().min(2).max(60).optional(),
          tenantName: z.string().min(2).max(120).optional(),
        }),
        response: {
          200: z.union([
            z.object({ session: authSessionSchema, memberships: z.array(membershipSchema) }),
            // 2FA account: no session yet; send challengeToken + code to POST /auth/2fa/verify.
            z.object({ twoFactorRequired: z.literal(true), challengeToken: z.string() }),
          ]),
        },
      },
    },
    async (request) => {
      return await verifyOtpAndProvision({
        email: request.body.email,
        token: request.body.token,
        tenantSlug: request.body.tenantSlug,
        tenantName: request.body.tenantName,
      });
    },
  );

  // ─── Exchange a Neon Auth token for a tenant session ───────────────────────
  //
  // Neon Auth proves the identity; this issues the session. Its token cannot BE
  // the session: EdDSA, 15 minutes, and no custom claims, so it cannot carry the
  // `tenantId` every other route reads. The client calls this once after signing
  // in with `@neon/auth` and then uses the token returned here.
  //
  // Rate limited like the other verify endpoints. It is unauthenticated by
  // design — the Neon token in the body IS the credential — and a forged one is
  // cheap to reject but not free, since rejection needs a signature check.
  typed.post(
    "/auth/neon/exchange",
    {
      preHandler: [authVerifyLimit],
      schema: {
        tags: ["auth"],
        summary: "Exchange a Neon Auth token for a tenant-scoped API JWT",
        body: z.object({
          token: z.string().min(16).max(4096),
          tenantSlug: z.string().min(2).max(60).optional(),
          tenantName: z.string().min(2).max(120).optional(),
        }),
        response: {
          200: z.union([
            z.object({ session: authSessionSchema, memberships: z.array(membershipSchema) }),
            // Same shape as the email-code path: 2FA still gates OUR session.
            z.object({ twoFactorRequired: z.literal(true), challengeToken: z.string() }),
          ]),
        },
      },
    },
    async (request) => {
      const identity = await verifyNeonToken(request.body.token);
      return await provisionFromNeonIdentity({
        identity,
        tenantSlug: request.body.tenantSlug,
        tenantName: request.body.tenantName,
      });
    },
  );

  // Lets the sign-in page know whether to offer Neon Auth at all, so a deployment
  // without it shows one working option instead of a button that 503s.
  typed.get(
    "/auth/neon/config",
    {
      schema: {
        tags: ["auth"],
        summary: "Whether sign-in with Neon Auth is available on this server",
        response: { 200: z.object({ enabled: z.boolean(), baseUrl: z.string().nullable() }) },
      },
    },
    async () => ({
      enabled: isNeonAuthConfigured(),
      // The auth server URL is public by nature: the browser has to reach it.
      baseUrl: env.NEON_AUTH_BASE_URL ?? null,
    }),
  );

  // ─── Auth Me ───────────────────────────────────────────────────────────────

  typed.get(
    "/auth/me",
    {
      preHandler: app.requireAuth,
      schema: {
        tags: ["auth"],
        summary: "Get current user with tenant memberships and permissions",
        response: { 200: authMeSchema },
      },
    },
    async (request) => {
      const auth = getAuth(request);
      return await getAuthenticatedUser(auth.userId, auth.tenantId);
    },
  );

  // ─── List My Memberships ───────────────────────────────────────────────────

  typed.get(
    "/auth/memberships",
    {
      preHandler: app.requireAuth,
      schema: {
        tags: ["auth"],
        summary: "List memberships for authenticated user",
        response: { 200: z.object({ memberships: z.array(membershipSchema) }) },
      },
    },
    async (request) => {
      const memberships = await listMembershipsForUser(getAuth(request).userId);
      return { memberships };
    },
  );
}
