/**
 * Central session/token store.
 *
 * Single source of truth for the auth token + userId persisted in
 * localStorage, plus the session-expiry event used to react to 401s.
 * Access the token through these helpers rather than reading
 * `localStorage` directly so storage details live in one place.
 */

const TOKEN_KEY = "token";
const USER_ID_KEY = "userId";
const WORKSPACE_KEY = "workspaceId";

/** Read the current auth token, or null if not signed in. */
export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

/** Read the current userId, or null if not signed in. */
export function getUserId(): string | null {
  return localStorage.getItem(USER_ID_KEY);
}

/**
 * Read the active workspace, or null when the user has not picked one.
 *
 * Null is a normal state, not an error: the backend falls back to the
 * organization's default workspace when the header is absent, so a fresh login
 * works before the switcher has loaded.
 */
export function getWorkspaceId(): string | null {
  return localStorage.getItem(WORKSPACE_KEY);
}

/** Persist the workspace the user switched to. */
export function setWorkspaceId(workspaceId: string): void {
  localStorage.setItem(WORKSPACE_KEY, workspaceId);
}

/** Persist the auth token + userId after a successful login. */
export function setSession(token: string, userId: string): void {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_ID_KEY, userId);
}

/** Clear all persisted session data (logout or expired session). */
export function clearSession(): void {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_ID_KEY);
  // The workspace belongs to the tenant of the session that just ended; keeping
  // it would send another tenant's workspace id on the next login's first request.
  localStorage.removeItem(WORKSPACE_KEY);
}

type SessionExpiredHandler = () => void;

const handlers = new Set<SessionExpiredHandler>();

/** Register a callback for expired/invalid sessions (401). Returns unsubscribe. */
export function onSessionExpired(fn: SessionExpiredHandler): () => void {
  handlers.add(fn);
  return () => {
    handlers.delete(fn);
  };
}

export function notifySessionExpired(): void {
  for (const fn of handlers) fn();
}
