import { request } from "./request";
import type { TenantMembership } from "../types";

/** Response shape shared by all login/verify endpoints. */
interface AuthSessionResponse {
  session: { token: string; userId: string; tenantId: string };
  memberships: TenantMembership[];
}
/** The email code was right but the account has 2FA: send challengeToken + code to verify2FA. */
export interface TwoFactorChallengeResponse {
  twoFactorRequired: true;
  challengeToken: string;
}

export const authApi = {
  demoLogin: () =>
    request<AuthSessionResponse>("/auth/demo-login", {
      method: "POST",
      headers: { Authorization: "" },
    }),


  startRegistration: (data: { email: string; displayName: string; tenantName?: string }) =>
    request<{ success: true; message: string }>("/auth/register/start", {
      method: "POST",
      body: JSON.stringify(data),
      headers: { Authorization: "" },
    }),

  verifyRegistration: (data: { email: string; token: string; tenantName?: string }) =>
    request<AuthSessionResponse | TwoFactorChallengeResponse>("/auth/passwordless/verify", {
      method: "POST",
      body: JSON.stringify({
        ...data,
        type: "signup",
      }),
      headers: { Authorization: "" },
    }),

  startPasswordless: (data: { email: string }) =>
    request<{ success: true; message: string }>("/auth/passwordless/start", {
      method: "POST",
      body: JSON.stringify(data),
      headers: { Authorization: "" },
    }),

  verifyPasswordless: (data: {
    email: string;
    token: string;
    type?: "email" | "magiclink" | "signup";
    tenantSlug?: string;
    tenantName?: string;
  }) =>
    request<AuthSessionResponse | TwoFactorChallengeResponse>("/auth/passwordless/verify", {
      method: "POST",
      body: JSON.stringify(data),
      headers: { Authorization: "" },
    }),
  /**
   * Trade a Neon Auth token for this app's tenant session.
   *
   * Neon Auth proves the identity; this issues the session. Its own token cannot
   * serve as one — 15 minutes, no `tenantId` claim — so it is exchanged once here
   * and then discarded. May answer with a 2FA challenge, exactly like the email
   * code path, because the second factor gates OUR token and Neon has no MFA.
   */
  exchangeNeonToken: (data: { token: string; tenantSlug?: string; tenantName?: string }) =>
    request<AuthSessionResponse | TwoFactorChallengeResponse>("/auth/neon/exchange", {
      method: "POST",
      body: JSON.stringify(data),
      headers: { Authorization: "" },
    }),
  /** Whether this server offers sign-in with Neon Auth, and the auth server URL. */
  neonConfig: () =>
    request<{ enabled: boolean; baseUrl: string | null }>("/auth/neon/config", {
      headers: { Authorization: "" },
    }),
  /** Second sign-in step for 2FA accounts: an authenticator code or a recovery code. */
  verify2FA: (data: { challengeToken: string; code: string }) =>
    request<AuthSessionResponse>("/auth/2fa/verify", {
      method: "POST",
      body: JSON.stringify(data),
      headers: { Authorization: "" },
    }),

  listMemberships: () => request<{ memberships: TenantMembership[] }>("/auth/memberships"),

  switchTenant: (tenantId: string) =>
    request<{ token: string; userId: string; tenantId: string }>(
      `/auth/tenants/${tenantId}/switch`,
      { method: "POST" },
    ),

  setup2FA: () =>
    request<{ secret: string; qrCodeUrl: string }>("/auth/2fa/setup", {
      method: "POST",
    }),

  enable2FA: (token: string) =>
    request<{ success: boolean; recoveryCodes: string[] }>("/auth/2fa/enable", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),

  /** Both need a current authenticator or recovery code, so a stolen session cannot use them. */
  disable2FA: (code: string) =>
    request<{ success: true }>("/auth/2fa/disable", { method: "POST", body: JSON.stringify({ code }) }),
  regenerateRecoveryCodes: (code: string) =>
    request<{ recoveryCodes: string[] }>("/auth/2fa/recovery-codes", { method: "POST", body: JSON.stringify({ code }) }),
  socialLogin: (data: {
    provider: string;
    code: string;
    redirectUri: string;
  }) =>
    request<{ token: string; userId: string }>("/auth/social", {
      method: "POST",
      body: JSON.stringify(data),
    }),

  getMe: () =>
    request<{
      userId: string;
      email: string;
      name: string;
      tenantId: string;
      roleId: string;
      roleName: string;
      systemKey: string | null;
      isOwner: boolean;
      permissions: string[];
      memberships: TenantMembership[];
      twoFactorEnabled: boolean;
      twoFactorRecoveryCodesRemaining: number;
    }>("/auth/me"),
};
