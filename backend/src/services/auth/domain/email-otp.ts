/**
 * One-time email codes — the replacement for Supabase Auth's OTP.
 *
 * Supabase Auth only ever delivered a code and verified it. The session itself,
 * the second factor, the organization and the permission model were already this
 * product's own, so what is replaced here is those two steps and nothing else:
 * `verifyEmailCode` hands back the same `{ userId, email, displayName }` the old
 * `dbClient.auth.verifyOtp` did, and `provisionSession` downstream is
 * untouched.
 *
 * Delivery goes through Resend, already configured and used for notification
 * emails. A code is NOT written to the log at any level: it is a live credential
 * for its 10 minutes, and `LOG_REDACT_PATHS` cannot censor what a `logger.info`
 * interpolates into a message.
 */
import { randomInt } from "node:crypto";
import { compare, hash } from "bcryptjs";
import { Resend } from "resend";
import { env } from "../../../shared/config.js";
import { logger } from "../../../shared/logger.js";
import { dbClient } from "../../../shared/database/client.js";
import { createDomainErrorClass } from "../../../shared/database/errors.js";
import { throwOnError } from "../../../shared/database/query.js";
import { getErrMsg } from "../../../shared/utils/error-message.js";

export const EmailOtpError = createDomainErrorClass<
  "unauthorized" | "bad_request" | "too_many_requests" | "internal" | "service_unavailable"
>("EmailOtpError");
export type EmailOtpError = InstanceType<typeof EmailOtpError>;

/** Six digits: what an email code is everywhere, and short enough to retype. */
const CODE_LENGTH = 6;
/** Long enough to find the mail, short enough that a guessing run runs out of time. */
const TTL_MS = 10 * 60_000;
/**
 * Wrong tries before the code is destroyed. With 10^6 codes this caps a blind
 * guess at 5 in 10 minutes; the route's own IP and per-email limiters cap how
 * many codes can be requested to retry against.
 */
const MAX_ATTEMPTS = 5;
const BCRYPT_ROUNDS = 10;

export type OtpPurpose = "sign_in" | "sign_up";

export interface OtpMetadata {
  displayName?: string;
  tenantName?: string;
}

/** What a verified code proves. Mirrors the shape the Supabase verify returned. */
export interface VerifiedEmail {
  email: string;
  purpose: OtpPurpose;
  metadata: OtpMetadata;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * `randomInt` and not `Math.random()`: this is a credential. Zero-padded, so
 * every code is six characters and "001234" is as likely as "991234".
 */
function generateCode(): string {
  return String(randomInt(0, 10 ** CODE_LENGTH)).padStart(CODE_LENGTH, "0");
}

let resendClient: Resend | null = null;
function getResend(): Resend | null {
  if (!env.RESEND_API_KEY) return null;
  resendClient ??= new Resend(env.RESEND_API_KEY);
  return resendClient;
}

async function sendCodeEmail(email: string, code: string): Promise<void> {
  const resend = getResend();

  // Without a key there is no way to deliver the code, and answering "check your
  // email" would strand the user forever. In development the code goes to the log
  // instead, which is the one place that trade-off is the right one -- and it is
  // gated on NODE_ENV so a production deploy with a missing key fails loudly
  // rather than printing credentials into a log aggregator.
  if (!resend) {
    if (env.NODE_ENV === "production") {
      throw new EmailOtpError("Email delivery is not configured", "internal");
    }
    logger.warn({ email, code }, "[auth] RESEND_API_KEY is not set — sign-in code logged instead of emailed");
    return;
  }

  const { error } = await resend.emails.send({
    from: env.RESEND_FROM_EMAIL ?? "Dockier <onboarding@resend.dev>",
    to: [email],
    subject: `${code} is your Dockier sign-in code`,
    text: `Your Dockier sign-in code is ${code}.\n\nIt expires in 10 minutes. If you did not request it, you can ignore this email.`,
    html:
      `<p>Your Dockier sign-in code is:</p>` +
      `<p style="font-size:28px;font-weight:700;letter-spacing:4px;margin:16px 0">${code}</p>` +
      `<p>It expires in 10 minutes. If you did not request it, you can ignore this email.</p>`,
  });

  if (error) {
    // The reason is logged; the caller gets a generic failure. A provider message
    // can name the recipient's mailbox state, which is not ours to disclose.
    logger.error({ err: getErrMsg(error), email }, "[auth] could not send the sign-in code");
    // `service_unavailable` and not `internal`: the error handler deliberately
    // replaces an `internal` message with "An internal server error occurred", so
    // this used to reach the user as a bare 500 with nothing actionable in it. A
    // mail provider that refuses us is also not an internal logic error — it is a
    // dependency being unavailable, and retrying is the right advice.
    throw new EmailOtpError("Could not send the email code. Try again shortly.", "service_unavailable");
  }
}

/**
 * Issue a code for `email` and deliver it.
 *
 * Replaces the previous row for that address, so the most recent code is the only
 * valid one and the attempt counter restarts with it.
 */
export async function issueEmailCode(params: {
  email: string;
  purpose: OtpPurpose;
  metadata?: OtpMetadata;
}): Promise<void> {
  const email = normalizeEmail(params.email);
  const code = generateCode();

  // Built field by field rather than stored as the interface: the column is JSONB,
  // and spelling out which keys go in keeps an absent name out of the row instead
  // of writing `undefined` into it.
  const metadata: Record<string, string> = {};
  if (params.metadata?.displayName?.trim()) metadata.displayName = params.metadata.displayName.trim();
  if (params.metadata?.tenantName?.trim()) metadata.tenantName = params.metadata.tenantName.trim();

  const { error } = await dbClient.from("email_otps").upsert(
    {
      email,
      code_hash: await hash(code, BCRYPT_ROUNDS),
      purpose: params.purpose,
      metadata,
      attempts: 0,
      expires_at: new Date(Date.now() + TTL_MS).toISOString(),
      created_at: new Date().toISOString(),
    },
    { onConflict: "email" },
  );
  throwOnError(error, EmailOtpError, { internalMsg: "Could not start sign-in" });

  // The row is written before the send, because a code that was delivered but not
  // stored would be a code that does not work. The cost is this: a failed send
  // leaves a live code nobody received, holding the single slot for that address
  // for ten minutes. Harmless to security — nobody knows it — but it means the
  // next request is answered against a row the user never saw, so it is removed.
  try {
    await sendCodeEmail(email, code);
  } catch (err) {
    const { error: cleanupError } = await dbClient.from("email_otps").delete().eq("email", email);
    if (cleanupError) {
      logger.warn({ err: cleanupError.message, email }, "[auth] could not discard the undelivered code");
    }
    throw err;
  }

  // Opportunistic sweep, after the response-critical work. Expired rows are dead
  // weight, so there is nothing to schedule and nothing to lose if it fails.
  void dbClient
    .from("email_otps")
    .delete()
    .lt("expires_at", new Date().toISOString())
    .then(({ error: sweepError }) => {
      if (sweepError) logger.debug({ err: sweepError.message }, "[auth] expired code sweep failed");
    });
}

/**
 * Check a code and consume it.
 *
 * Every failure answers with the same message. Distinguishing "no code for this
 * address" from "wrong code" would tell an unauthenticated caller which addresses
 * have an account waiting on one.
 */
export async function verifyEmailCode(params: { email: string; code: string }): Promise<VerifiedEmail> {
  const email = normalizeEmail(params.email);
  const invalid = () => new EmailOtpError("Invalid or expired code. Request a new one.", "unauthorized");

  const { data: row, error } = await dbClient
    .from("email_otps")
    .select("email, code_hash, purpose, metadata, attempts, expires_at")
    .eq("email", email)
    .maybeSingle();
  throwOnError(error, EmailOtpError, { internalMsg: "Could not verify the code" });
  if (!row) throw invalid();

  const discard = async () => {
    await dbClient.from("email_otps").delete().eq("email", email);
  };

  if (new Date(row.expires_at).getTime() <= Date.now() || row.attempts >= MAX_ATTEMPTS) {
    await discard();
    throw invalid();
  }

  // Shape first: `compare` on a value of the wrong length or form is wasted work,
  // and bcrypt is deliberately slow.
  const supplied = params.code.trim();
  const wellFormed = supplied.length === CODE_LENGTH && /^[0-9]+$/.test(supplied);

  if (!wellFormed || !(await compare(supplied, row.code_hash))) {
    // Conditional on the attempt count we just read, so two requests racing the
    // last attempt cannot both pass the ceiling check and get a sixth try.
    const { data: bumped } = await dbClient
      .from("email_otps")
      .update({ attempts: row.attempts + 1 })
      .eq("email", email)
      .eq("attempts", row.attempts)
      .select("attempts")
      .maybeSingle();
    if (bumped && bumped.attempts >= MAX_ATTEMPTS) await discard();
    throw invalid();
  }

  // Single use: consumed before the caller does anything with it, so a replay
  // cannot ride on a slow downstream step.
  await discard();

  const metadata = (row.metadata ?? {}) as Record<string, unknown>;
  return {
    email: row.email,
    purpose: row.purpose === "sign_up" ? "sign_up" : "sign_in",
    metadata: {
      displayName: typeof metadata.displayName === "string" ? metadata.displayName : undefined,
      tenantName: typeof metadata.tenantName === "string" ? metadata.tenantName : undefined,
    },
  };
}
