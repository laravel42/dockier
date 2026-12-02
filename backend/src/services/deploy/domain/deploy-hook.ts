/**
 * Project Deploy Hook Tokens
 *
 * The project-specific deploy hook (`POST /projects/:projectId/deploy/hook`)
 * is self-authenticating: the only credential is the `token` query param.
 *
 * Historically that token was `projectId.slice(0, 8)` — derived entirely from
 * the caller-visible project id, so anyone who knew the URL knew the secret.
 * Projects now get a strong random token stored at `settings.deployHookToken`
 * when push-to-deploy is enabled, and the legacy prefix stays accepted so hook
 * URLs already configured on a Git provider keep working.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { supabaseAdmin } from "../../../shared/supabase/client.js";
import { encryptJson, decryptJson } from "../../../shared/auth/crypto.js";
import { logger } from "../../../shared/logger.js";

/** Generate a strong deploy hook token (64 hex chars / 256 bits). */
export function generateDeployHookToken(): string {
  return randomBytes(32).toString("hex");
}

/**
 * The legacy, caller-derivable token: the first 8 characters of the project id.
 *
 * Still accepted as a fallback for hook URLs already in the wild (the frontend
 * builds one from `project.id.slice(0, 8)`), which is why it must not be removed.
 */
export function legacyDeployHookToken(projectId: string): string {
  return projectId.slice(0, 8);
}

/** Compare two strings in constant time, with a length pre-check. */
function timingSafeMatch(provided: string, expected: string): boolean {
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  if (providedBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(providedBuffer, expectedBuffer);
}

export interface VerifyDeployHookTokenParams {
  projectId: string;
  /** The token supplied by the caller. */
  provided: string;
  /** The strong token stored at `settings.deployHookToken`, when the project has one. */
  storedToken?: string | null;
}

/**
 * Verify a deploy hook token against the stored strong token and the legacy
 * project-id prefix.
 *
 * Both candidates are evaluated before the result is combined — no
 * short-circuiting — so the work done does not reveal which candidate matched.
 */
export function verifyDeployHookToken(params: VerifyDeployHookTokenParams): boolean {
  const { projectId, provided, storedToken } = params;
  if (!provided) return false;

  const legacyMatch = timingSafeMatch(provided, legacyDeployHookToken(projectId));
  const storedMatch = storedToken ? timingSafeMatch(provided, storedToken) : false;

  return legacyMatch || storedMatch;
}

/**
 * Load the repo/branch/settings a deploy hook call needs.
 *
 * Returns the raw Supabase `{ project, error }` pair so the route can keep its
 * existing "Project not found" response for either failure mode.
 */
export async function getProjectForDeployHook(projectId: string) {
  const { data: project, error } = await supabaseAdmin
    .from("projects")
    .select("id, organization_id, repository, branch, connection_id, settings")
    .eq("id", projectId)
    .maybeSingle();

  return { project, error };
}

/** Read the strong deploy hook token out of a project's `settings` jsonb. */
export function readStoredDeployHookToken(settings: Record<string, unknown> | null): string | null {
  const stored = settings?.deployHookToken;
  return typeof stored === "string" && stored.length > 0 ? stored : null;
}

// ─── Provider-registered webhooks ──────────────────────────────────

/**
 * A webhook Dockier registered on the provider for this project.
 *
 * `secret` is what the provider signs its deliveries with, so an
 * auto-registered hook URL carries NO token in its query string — nothing
 * secret ends up in the provider's delivery log or in a proxy access log. It is
 * stored encrypted (`projects.settings` is plain jsonb, and this is a
 * credential, same class as a git PAT).
 *
 * `hookId` is the provider's own id for the hook, kept so disabling
 * push-to-deploy can delete the hook instead of orphaning it.
 */
export interface StoredDeployHook {
  provider: string;
  hookId: string;
  secret: string;
}

/** Generate a webhook signing secret (64 hex chars / 256 bits). */
export function generateDeployHookSecret(): string {
  return randomBytes(32).toString("hex");
}

/** Encrypt a {@link StoredDeployHook} for `settings.deployHook`. */
export function encryptStoredDeployHook(hook: StoredDeployHook): Record<string, unknown> {
  return { provider: hook.provider, hookId: hook.hookId, secretEnc: encryptJson(hook.secret) };
}

/**
 * Read back `settings.deployHook`. Returns null when absent or undecryptable —
 * a rotated ENV_ENCRYPTION_KEY must not make the route throw on every delivery,
 * it just falls back to token authentication.
 */
export function readStoredDeployHook(settings: Record<string, unknown> | null): StoredDeployHook | null {
  const raw = settings?.deployHook;
  if (!raw || typeof raw !== "object") return null;
  const { provider, hookId, secretEnc } = raw as Record<string, unknown>;
  if (typeof provider !== "string" || typeof hookId !== "string" || typeof secretEnc !== "string") return null;
  try {
    const secret = decryptJson(secretEnc);
    if (typeof secret !== "string" || !secret) return null;
    return { provider, hookId, secret };
  } catch (err) {
    logger.warn({ err, provider }, "[deploy-hook] Stored webhook secret could not be decrypted");
    return null;
  }
}

/**
 * Verify a delivery against the secret the provider was given.
 *
 * Each provider has its own scheme, and none of them is the `x-webhook-signature`
 * header `requireWebhookSignature` expects — which is why the HMAC-signed
 * endpoint could never be called by a provider at all:
 *  - GitHub: `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the raw body>`
 *  - GitLab: `X-Gitlab-Token: <the secret itself>`, no HMAC
 *  - Bitbucket signs nothing, so it has no verifiable form here.
 *
 * `rawBody` must be the bytes as received: a re-serialized body changes key
 * order and spacing and never matches.
 */
export function verifyProviderSignature(params: {
  headers: Record<string, string | string[] | undefined>;
  rawBody: string | undefined;
  secret: string;
}): boolean {
  const { headers, rawBody, secret } = params;
  if (!secret) return false;

  const header = (name: string): string => {
    const value = headers[name];
    return Array.isArray(value) ? value[0] ?? "" : value ?? "";
  };

  const gitlabToken = header("x-gitlab-token");
  if (gitlabToken) return timingSafeMatch(gitlabToken, secret);

  const githubSignature = header("x-hub-signature-256");
  if (githubSignature && rawBody !== undefined) {
    const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
    return timingSafeMatch(githubSignature, expected);
  }

  return false;
}
