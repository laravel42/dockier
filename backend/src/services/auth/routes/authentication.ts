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
import {
  findUserIdByEmail,
  performDemoLogin,
  performPasswordLogin,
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
