/**
 * Provider-side push webhook registration.
 *
 * Push-to-deploy used to be a toggle plus a URL the user had to paste into
 * their provider by hand — the setting said "automatically trigger a new
 * deployment" and automated nothing. This registers the hook with the
 * connection the project already uses.
 *
 * Bitbucket is deliberately not supported: it signs no delivery, so a hook it
 * called could only be authenticated by the token in the URL, which is the
 * thing registration exists to avoid. Its repos keep the manual path.
 */
import { getGitConnectionCredentials } from "../../../shared/service-clients/git-connections.js";
import { parseRepositoryRef } from "./repo-ref.js";
import * as github from "./providers/github-client.js";
import * as gitlab from "./providers/gitlab-client.js";
import type { ConnectionLike } from "./providers/provider-client.js";

export type PushWebhookResult =
  | { status: "registered"; provider: string; hookId: string }
  /** Registration is not possible; the caller falls back to the manual URL. */
  | { status: "unsupported"; reason: string }
  /** The provider refused (no admin rights on the repo, repo gone, …). */
  | { status: "failed"; reason: string };

const SUPPORTED = new Set(["github", "gitlab", "gitlab_self_hosted"]);

function clientFor(provider: string) {
  return provider === "github" ? github : gitlab;
}

async function connectionFor(connectionId: string, tenantId: string): Promise<ConnectionLike | null> {
  const creds = await getGitConnectionCredentials(connectionId, tenantId);
  if (!creds || !creds.token) return null;
  return { provider: creds.provider, personal_token: creds.token, endpoint: creds.endpoint || null };
}

/**
 * Register a push webhook for a project's repository.
 *
 * Never throws: every failure is a result the caller can show, because the
 * toggle must still turn on with the manual URL when the provider says no.
 */
export async function registerPushWebhook(params: {
  connectionId: string;
  tenantId: string;
  repository: string;
  url: string;
  secret: string;
}): Promise<PushWebhookResult> {
  const ref = parseRepositoryRef(params.repository);
  if (!ref) return { status: "unsupported", reason: "Could not read owner/repo from the project's repository" };
  if (!params.connectionId) return { status: "unsupported", reason: "This project has no git connection" };

  const connection = await connectionFor(params.connectionId, params.tenantId);
  if (!connection) return { status: "unsupported", reason: "The project's git connection has no usable token" };
  if (!SUPPORTED.has(connection.provider)) {
    return { status: "unsupported", reason: `${connection.provider} cannot sign webhook deliveries` };
  }

  try {
    const { hookId } = await clientFor(connection.provider).createPushWebhook(connection, {
      owner: ref.owner,
      repo: ref.repo,
      url: params.url,
      secret: params.secret,
    });
    return { status: "registered", provider: connection.provider, hookId };
  } catch (err) {
    return { status: "failed", reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Delete a previously registered push webhook. Never throws: disabling
 * push-to-deploy must succeed even if the hook cannot be removed, and the
 * caller reports what was left behind.
 */
export async function unregisterPushWebhook(params: {
  connectionId: string;
  tenantId: string;
  repository: string;
  provider: string;
  hookId: string;
}): Promise<{ removed: boolean; reason?: string }> {
  const ref = parseRepositoryRef(params.repository);
  if (!ref) return { removed: false, reason: "Could not read owner/repo from the project's repository" };
  if (!SUPPORTED.has(params.provider)) return { removed: false, reason: `${params.provider} hooks are not managed here` };

  const connection = await connectionFor(params.connectionId, params.tenantId);
  if (!connection) return { removed: false, reason: "The project's git connection has no usable token" };

  try {
    await clientFor(params.provider).deletePushWebhook(connection, {
      owner: ref.owner,
      repo: ref.repo,
      hookId: params.hookId,
    });
    return { removed: true };
  } catch (err) {
    return { removed: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
