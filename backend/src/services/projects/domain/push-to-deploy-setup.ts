/**
 * Turning push-to-deploy on and off for a project.
 *
 * The toggle used to be a plain `settings.pushToDeploy` write, leaving the user
 * to paste a hook URL into their provider by hand. Enabling now also registers
 * the webhook with the project's git connection, and disabling removes it, so
 * the setting does what its description promises.
 *
 * Both operations are idempotent and never leave a hook the project cannot
 * find again: the provider's hook id is stored in `settings.deployHook`
 * alongside the signing secret, and a re-enable deletes the previous hook
 * before creating a new one.
 */
import { env } from "../../../shared/config.js";
import { logger } from "../../../shared/logger.js";
import {
  encryptStoredDeployHook,
  generateDeployHookSecret,
  generateDeployHookToken,
  readStoredDeployHook,
} from "../../deploy/domain/deploy-hook.js";
import { registerPushWebhook, unregisterPushWebhook } from "../../git-integration/domain/push-webhooks.js";
import { supabaseAdmin } from "../../../shared/supabase/client.js";
import { getProject, updateProject } from "./projects.js";

export type RegistrationStatus = "registered" | "manual" | "unsupported" | "failed";

export interface PushToDeploySetup {
  pushToDeploy: boolean;
  /** The URL a provider should call. Token-bearing only when not auto-registered. */
  hookUrl: string;
  registration: { status: RegistrationStatus; provider?: string; reason?: string };
  /** False when the project has never deployed, so a push would do nothing yet. */
  canDeploy: boolean;
}

/**
 * Base URL a provider must be able to reach, or null when this deployment does
 * not know its own public address.
 *
 * `API_PUBLIC_URL` is the backend's own idea of where it is published, which is
 * the only thing a provider can be given. The frontend used to build this URL
 * from `VITE_API_BASE || window.location.origin`: in local development that
 * prints `http://127.0.0.1:4000`, a URL no provider can reach, and in a deployed
 * build it prints the FRONTEND origin whenever that variable was not baked in.
 */
function hookBaseUrl(): string | null {
  return env.API_PUBLIC_URL ? env.API_PUBLIC_URL.replace(/\/$/, "") : null;
}

/**
 * The hook URL. Absolute when `API_PUBLIC_URL` is set; otherwise a path, which
 * the frontend prefixes with its own API base so local development still shows
 * something callable by curl.
 */
function buildHookUrl(projectId: string, token: string | null): string {
  const base = hookBaseUrl() ?? "";
  const path = `/projects/${projectId}/deploy/hook`;
  return token ? `${base}${path}?token=${encodeURIComponent(token)}` : `${base}${path}`;
}

/** Whether the project has a deployment to copy a configuration from. */
async function hasPreviousDeployment(projectId: string, tenantId: string): Promise<boolean> {
  const { data } = await supabaseAdmin
    .from("deployments")
    .select("id")
    .eq("project_id", projectId)
    .eq("organization_id", tenantId)
    .neq("status", "destroyed")
    .limit(1);
  return (data?.length ?? 0) > 0;
}

/**
 * Enable push-to-deploy, registering the provider webhook when possible.
 *
 * `rotate` issues a fresh token and secret, which is the only way to invalidate
 * a hook URL that leaked: the token is never rotated implicitly, so URLs
 * already configured keep working.
 */
export async function enablePushToDeploy(params: {
  projectId: string;
  tenantId: string;
  rotate?: boolean;
}): Promise<PushToDeploySetup> {
  const { projectId, tenantId, rotate = false } = params;
  const project = await getProject(projectId, tenantId);
  const settings = (project.settings ?? {}) as Record<string, unknown>;

  const existingHook = readStoredDeployHook(settings);
  // Remove the previous hook first: a second hook on the same repo would
  // deliver every push twice, and its secret would no longer be stored.
  if (existingHook) {
    const removal = await unregisterPushWebhook({
      connectionId: project.connectionId,
      tenantId,
      repository: project.repository,
      provider: existingHook.provider,
      hookId: existingHook.hookId,
    });
    if (!removal.removed) {
      logger.warn({ projectId, reason: removal.reason }, "[push-to-deploy] Could not remove the previous webhook");
    }
  }

  const existingToken = typeof settings.deployHookToken === "string" ? settings.deployHookToken : "";
  const token = rotate || !existingToken ? generateDeployHookToken() : existingToken;
  const secret = generateDeployHookSecret();

  const base = hookBaseUrl();
  const registration = base
    ? await registerPushWebhook({
        connectionId: project.connectionId,
        tenantId,
        repository: project.repository,
        // Auto-registered hooks authenticate by signature, so no token here.
        url: buildHookUrl(projectId, null),
        secret,
      })
    : ({
        status: "unsupported",
        reason: "This instance has no public API URL configured (API_PUBLIC_URL), so no URL can be handed to a provider",
      } as const);

  const nextSettings: Record<string, unknown> = {
    pushToDeploy: true,
    deployHookToken: token,
    deployHook:
      registration.status === "registered"
        ? encryptStoredDeployHook({ provider: registration.provider, hookId: registration.hookId, secret })
        : null,
  };

  await updateProject({ projectId, tenantId, settings: nextSettings });

  return {
    pushToDeploy: true,
    // Registered hooks are reachable without the token; the manual path needs it.
    hookUrl: buildHookUrl(projectId, registration.status === "registered" ? null : token),
    registration:
      registration.status === "registered"
        ? { status: "registered", provider: registration.provider }
        : { status: registration.status === "failed" ? "failed" : "unsupported", reason: registration.reason },
    canDeploy: await hasPreviousDeployment(projectId, tenantId),
  };
}

/** Disable push-to-deploy and remove the registered webhook, if any. */
export async function disablePushToDeploy(params: {
  projectId: string;
  tenantId: string;
}): Promise<{ pushToDeploy: false; removedWebhook: boolean; reason?: string }> {
  const { projectId, tenantId } = params;
  const project = await getProject(projectId, tenantId);
  const settings = (project.settings ?? {}) as Record<string, unknown>;
  const hook = readStoredDeployHook(settings);

  let removedWebhook = false;
  let reason: string | undefined;
  if (hook) {
    const removal = await unregisterPushWebhook({
      connectionId: project.connectionId,
      tenantId,
      repository: project.repository,
      provider: hook.provider,
      hookId: hook.hookId,
    });
    removedWebhook = removal.removed;
    reason = removal.reason;
  }

  // The stored hook is cleared either way: keeping a record of a hook we may
  // have failed to delete would make a later enable try to delete it again and
  // report that failure instead of its own result. The reason is returned so
  // the user can remove it in the provider.
  await updateProject({
    projectId,
    tenantId,
    settings: { pushToDeploy: false, deployHook: null },
  });

  return { pushToDeploy: false, removedWebhook, reason };
}

/** Current state, for rendering the setting without changing anything. */
export async function getPushToDeployStatus(projectId: string, tenantId: string): Promise<PushToDeploySetup> {
  const project = await getProject(projectId, tenantId);
  const settings = (project.settings ?? {}) as Record<string, unknown>;
  const hook = readStoredDeployHook(settings);
  const enabled = settings.pushToDeploy === true;
  const token = typeof settings.deployHookToken === "string" ? settings.deployHookToken : null;

  return {
    pushToDeploy: enabled,
    hookUrl: buildHookUrl(projectId, hook ? null : token),
    registration: hook ? { status: "registered", provider: hook.provider } : { status: "manual" },
    canDeploy: await hasPreviousDeployment(projectId, tenantId),
  };
}
