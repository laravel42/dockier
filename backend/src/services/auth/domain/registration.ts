import { randomUUID } from "node:crypto";
import { compare } from "bcryptjs";
import { dbClient } from "../../../shared/database/client.js";
import { nowIso } from "../../../shared/utils/time.js";
import { createDomainErrorClass } from "../../../shared/database/errors.js";
import { throwOnError } from "../../../shared/database/query.js";
import { seedDefaultRoles } from "../../roles/seed.js";
import { listMembershipsForUser, type Membership } from "./membership.js";
import { verifyEmailCode, type OtpMetadata } from "./email-otp.js";
import type { NeonIdentity } from "../../../shared/auth/neon-identity.js";
import { signTenantToken, signTwoFactorChallenge, verifyTwoFactorChallenge, type TwoFactorChallenge } from "./session.js";
import { isTwoFactorEnabled, verifySecondFactor } from "./two-factor.js";
import { emit } from "../../../shared/events.js";

export const RegistrationError = createDomainErrorClass<"unauthorized" | "forbidden" | "bad_request" | "too_many_requests" | "internal">("RegistrationError");
export type RegistrationError = InstanceType<typeof RegistrationError>;

/**
 * Find a user id by email.
 *
 * `public.users` is now the only user directory. It used to be a cache in front of
 * Supabase's `auth.users`, with a `listUsers` scan behind it for the case where the
 * two had drifted apart — a case that cannot exist once there is one table.
 * `users.email` is UNIQUE, so this is a single indexed lookup.
 */
export async function findUserIdByEmail(email: string): Promise<string | null> {
  const { data, error } = await dbClient
    .from("users")
    .select("id")
    .eq("email", email.toLowerCase())
    .maybeSingle();
  throwOnError(error, RegistrationError, { internalMsg: "Failed to look up user" });
  return data?.id ?? null;
}

/** The demo user's id, created on first use. Development only. */
export async function resolveDemoUserId(email: string): Promise<string> {
  return (await findUserIdByEmail(email)) ?? randomUUID();
}

/**
 * Turn a verified Neon Auth identity into a session in this product.
 *
 * Neon Auth owns the credential; everything past this point is ours. The account
 * is found by `auth_subject` first, which is the only identifier Neon controls and
 * the only one that cannot be claimed by someone else.
 *
 * **Linking an existing account by email requires a verified address.** On a first
 * sign-in the subject is unknown, so the only way to reach an account that already
 * exists is to match its email — and if an unverified address were enough, anyone
 * could register that email at Neon and take over the Dockier account behind it.
 * Creating a NEW account from an unverified address is fine, because there is
 * nothing to steal; it is the link that has to be earned.
 *
 * Note the branch setting this depends on: "Verify email at signup" is OFF by
 * default on a Neon branch, so until it is enabled no existing account can be
 * linked, and the refusal below is what a returning user sees.
 */
export async function provisionFromNeonIdentity(params: {
  identity: NeonIdentity;
  tenantSlug?: string;
  tenantName?: string;
}): Promise<LoginResult | TwoFactorRequiredResult> {
  const { identity } = params;

  const { data: bySubject, error: subjectError } = await dbClient
    .from("users")
    .select("id, email, name")
    .eq("auth_subject", identity.subject)
    .maybeSingle();
  throwOnError(subjectError, RegistrationError, { internalMsg: "Failed to look up the account" });

  let userId = bySubject?.id;
  let displayName = bySubject?.name;

  if (!userId) {
    const { data: byEmail, error: emailError } = await dbClient
      .from("users")
      .select("id, name, auth_subject")
      .eq("email", identity.email)
      .maybeSingle();
    throwOnError(emailError, RegistrationError, { internalMsg: "Failed to look up the account" });

    if (byEmail) {
      // Someone else's Neon identity already owns this row. Two subjects cannot
      // share an account, and silently re-pointing it would hand the account over.
      if (byEmail.auth_subject && byEmail.auth_subject !== identity.subject) {
        throw new RegistrationError(
          "This email is already linked to a different sign-in. Contact an administrator.",
          "forbidden",
        );
      }
      if (!identity.emailVerified) {
        throw new RegistrationError(
          "Confirm your email address with Neon before signing in, so the existing account can be linked to it.",
          "forbidden",
        );
      }

      // Conditional on the column still being NULL, so two concurrent first
      // sign-ins cannot both believe they linked it.
      const { data: linked, error: linkError } = await dbClient
        .from("users")
        .update({ auth_subject: identity.subject, updated_at: nowIso() })
        .eq("id", byEmail.id)
        .is("auth_subject", null)
        .select("id")
        .maybeSingle();
      throwOnError(linkError, RegistrationError, { internalMsg: "Failed to link the account" });
      if (!linked) {
        throw new RegistrationError("This email is already linked to a different sign-in.", "forbidden");
      }

      userId = byEmail.id;
      displayName = byEmail.name;
    }
  }

  if (!userId) {
    // A brand-new account. `users.id` is generated here and stays ours.
    userId = randomUUID();
    const { error: insertError } = await dbClient.from("users").insert({
      id: userId,
      email: identity.email,
      name: identity.name || identity.email.split("@")[0],
      auth_subject: identity.subject,
      organization_id: null,
      created_at: nowIso(),
    });
    if (insertError) {
      // Two concurrent first sign-ins for the same new address: one wins the
      // unique index, and the loser reads the winner's row instead of failing.
      if (insertError.code === "23505") {
        const existing = await findUserIdByEmail(identity.email);
        if (!existing) throw new RegistrationError("Failed to create the account", "internal", insertError);
        userId = existing;
      } else {
        throw new RegistrationError("Failed to create the account", "internal", insertError);
      }
    }
    displayName = identity.name || identity.email.split("@")[0];
  }

  const challenge: TwoFactorChallenge = {
    userId,
    email: identity.email,
    displayName: displayName || identity.email.split("@")[0],
    tenantSlug: params.tenantSlug,
    tenantName: params.tenantName,
  };

  // Unchanged from the email-code path: a second factor still gates OUR session.
  // Neon Auth has no MFA, so this is the only place 2FA is enforced.
  if (await isTwoFactorEnabled(userId)) {
    return { twoFactorRequired: true, challengeToken: signTwoFactorChallenge(challenge) };
  }
  return provisionSession(challenge);
}

export interface DemoLoginResult {
  session: { token: string; userId: string; tenantId: string };
  memberships: Membership[];
}

/**
 * Perform a full demo login: resolve user, upsert org, seed roles, return session.
 */
export async function performDemoLogin(): Promise<DemoLoginResult> {
  const demoTenantId = "00000000-0000-4000-8000-000000000010";
  const demoEmail = "demo@dockier.local";
  const demoName = "Demo User";
  const demoTenantName = "Demo Workspace";
  const demoTenantSlug = "demo-workspace";
  const now = nowIso();
  const demoUserId = await resolveDemoUserId(demoEmail);

  // On `email`, not `id`: the id is generated when the demo user does not exist yet,
  // so conflicting on it would insert a second row for the same address and hit the
  // UNIQUE index on email instead.
  const { error: userError } = await dbClient.from("users").upsert(
    { id: demoUserId, email: demoEmail, name: demoName, organization_id: null, created_at: now },
    { onConflict: "email" },
  );
  throwOnError(userError, RegistrationError, { internalMsg: "Failed to upsert demo user" });

  const { error: orgError } = await dbClient.from("organizations").upsert(
    { id: demoTenantId, name: demoTenantName, slug: demoTenantSlug, created_by: demoUserId },
    { onConflict: "id" },
  );
  throwOnError(orgError, RegistrationError, { internalMsg: "Failed to upsert demo organization" });

  const { error: syncError } = await dbClient
    .from("users")
    .update({ organization_id: demoTenantId, updated_at: now })
    .eq("id", demoUserId);
  throwOnError(syncError, RegistrationError, { internalMsg: "Failed to sync demo user organization" });

  const { adminRoleId } = await seedDefaultRoles(demoTenantId);
  if (!adminRoleId) {
    throw new RegistrationError("Failed to seed admin role for demo workspace", "internal");
  }

  // Demo org enforces a single owner. Reset memberships when the auth user id changes.
  const { error: clearError } = await dbClient
    .from("organization_memberships")
    .delete()
    .eq("organization_id", demoTenantId);
  throwOnError(clearError, RegistrationError, { internalMsg: "Failed to reset demo memberships" });

  const { data: membership, error: membershipError } = await dbClient
    .from("organization_memberships")
    .insert({
      organization_id: demoTenantId,
      user_id: demoUserId,
      role_id: adminRoleId,
      is_owner: true,
      status: "active",
    })
    .select("id")
    .single();
  throwOnError(membershipError, RegistrationError, { internalMsg: "Failed to create demo membership" });
  if (!membership) {
    throw new RegistrationError("Failed to create demo membership", "internal");
  }

  emit("tenant:created", { tenantId: demoTenantId });

  return {
    session: {
      token: signTenantToken({ userId: demoUserId, email: demoEmail, tenantId: demoTenantId }),
      userId: demoUserId,
      tenantId: demoTenantId,
    },
    memberships: [
      {
        id: membership.id,
        tenantId: demoTenantId,
        tenantName: demoTenantName,
        tenantSlug: demoTenantSlug,
        roleName: "Admin",
        isOwner: true,
      },
    ],
  };
}

export interface PasswordLoginParams {
  email: string;
  password: string;
}

export interface LoginResult {
  session: { token: string; userId: string; tenantId: string };
  memberships: Membership[];
}

/**
 * Password login (development only — the route is gated on `ENABLE_DEV_LOGIN`).
 *
 * Checks bcrypt against `users.password_hash`, the column this table has always
 * had. It used to call Supabase's `signInWithPassword`, which meant the password
 * lived in a system this product no longer uses; it never created an account, and
 * it still does not — a row without a hash cannot sign in this way.
 */
export async function performPasswordLogin(params: PasswordLoginParams): Promise<LoginResult> {
  const email = params.email.trim().toLowerCase();

  const { data: user, error } = await dbClient
    .from("users")
    .select("id, email, password_hash")
    .eq("email", email)
    .maybeSingle();
  throwOnError(error, RegistrationError, { internalMsg: "Failed to look up user" });

  // One message for "no such user" and for "wrong password", so the endpoint does
  // not report which addresses have an account. The hash comparison is skipped when
  // there is no hash, which does leak timing — acceptable only because this route
  // cannot be enabled in production.
  const wrong = () => new RegistrationError("Invalid email or password", "unauthorized");
  if (!user?.password_hash) throw wrong();
  if (!(await compare(params.password, user.password_hash))) throw wrong();

  const userId = user.id;
  const memberships = await listMembershipsForUser(userId);
  const selected = memberships[0];
  if (!selected) throw new RegistrationError("No organization membership found. Contact your admin.", "forbidden");

  // Sync user's active org
  const { error: syncError } = await dbClient
    .from("users")
    .update({ organization_id: selected.tenantId, updated_at: nowIso() })
    .eq("id", userId);
  if (syncError) throw new RegistrationError("Failed to sync active organization", "internal", syncError);

  return {
    session: {
      token: signTenantToken({ userId, email, tenantId: selected.tenantId }),
      userId,
      tenantId: selected.tenantId,
    },
    memberships,
  };
}

export interface VerifyOtpParams {
  email: string;
  token: string;
  tenantSlug?: string;
  tenantName?: string;
}

/** The email code was right but the account has 2FA: the client must send the second factor. */
export interface TwoFactorRequiredResult {
  twoFactorRequired: true;
  challengeToken: string;
}

/**
 * Verify the email code and provision user + tenant if needed.
 *
 * For an account with 2FA enabled no session is issued here: the email code
 * alone used to be enough, which made enabling 2FA protect nothing.
 *
 * There is no `type` parameter any more. It carried Supabase's
 * `"email" | "magiclink" | "signup"` from the client, so the caller declared at
 * verify time whether this was a signup. Whether an account may be created is now
 * decided by the `purpose` stored when the code was issued, which is the request
 * that actually knows.
 */
export async function verifyOtpAndProvision(params: VerifyOtpParams): Promise<LoginResult | TwoFactorRequiredResult> {
  const verified = await verifyEmailCode({ email: params.email, code: params.token });
  const email = verified.email;

  // An existing account signs in whatever the code was issued for. A code issued
  // for sign-in cannot bring an account into being: that path exists so a typo'd
  // address does not silently create a workspace.
  let userId = await findUserIdByEmail(email);
  if (!userId) {
    if (verified.purpose !== "sign_up") {
      throw new RegistrationError("No account for this email. Sign up first.", "unauthorized");
    }
    userId = randomUUID();
  }

  const displayName = resolveDisplayName(email, verified.metadata);
  const challenge: TwoFactorChallenge = {
    userId,
    email,
    displayName,
    metadataTenantName: verified.metadata.tenantName,
    tenantSlug: params.tenantSlug,
    tenantName: params.tenantName,
  };

  if (await isTwoFactorEnabled(userId)) {
    return { twoFactorRequired: true, challengeToken: signTwoFactorChallenge(challenge) };
  }
  return provisionSession(challenge);
}

/** The name given at sign-up, falling back to the local part of the address. */
function resolveDisplayName(email: string, metadata: OtpMetadata): string {
  const given = metadata.displayName?.trim();
  return given || email.split("@")[0];
}
/** Second step of a 2FA sign-in: the challenge from the email step plus a TOTP or recovery code. */
export async function completeTwoFactorLogin(challengeToken: string, code: string): Promise<LoginResult> {
  const challenge = verifyTwoFactorChallenge(challengeToken);
  if (!challenge) throw new RegistrationError("This sign-in expired. Request a new email code.", "unauthorized");
  if (!(await verifySecondFactor(challenge.userId, code))) {
    throw new RegistrationError("Invalid authentication or recovery code", "unauthorized");
  }
  return provisionSession(challenge);
}
async function provisionSession(params: TwoFactorChallenge): Promise<LoginResult> {
  const { userId, email, displayName, metadataTenantName } = params;

  // On `email`, not `id`: for a brand-new account the id was generated a moment
  // ago, so conflicting on it would insert a second row for the same address and
  // break on the UNIQUE index on email. `email` is the stable identity now that
  // ids are no longer handed down from Supabase's auth.users.
  //
  // `name` is left out of the conflicting path deliberately: a returning user who
  // renamed themselves must not have that overwritten by whatever the sign-up form
  // once said. It is set on insert only, via the INSERT payload below.
  const { error: userError } = await dbClient.from("users").upsert(
    { id: userId, email, name: displayName, organization_id: null, created_at: nowIso() },
    { onConflict: "email", ignoreDuplicates: true },
  );
  if (userError) throw new RegistrationError("Failed to upsert user record", "internal", userError);

  let memberships = await listMembershipsForUser(userId);
  let selected: Membership | undefined = memberships[0];

  if (params.tenantSlug) {
    selected = memberships.find((m) => m.tenantSlug === params.tenantSlug);
    if (!selected) throw new RegistrationError("No membership in requested tenant", "forbidden");
  }

  // No existing membership — create a new org and make user Primary Owner
  if (!selected) {
    const tenantName = params.tenantName?.trim() || metadataTenantName || `${displayName}'s workspace`;
    const tenantSlugBase = slugifyTenant(tenantName) || "workspace";
    const tenantSlug = `${tenantSlugBase}-${userId.slice(0, 6)}`;

    const { data: org, error: orgError } = await dbClient
      .from("organizations")
      .insert({ name: tenantName, slug: tenantSlug, created_by: userId })
      .select("id,name,slug")
      .single();
    if (orgError || !org) throw new RegistrationError("Failed to create tenant", "internal", orgError);

    const { adminRoleId } = await seedDefaultRoles(org.id);

    const { data: createdMembership, error: membershipError } = await dbClient
      .from("organization_memberships")
      .insert({
        organization_id: org.id,
        user_id: userId,
        role_id: adminRoleId,
        is_owner: true,
        status: "active",
      })
      .select("id,organization_id,is_owner")
      .single();
    if (membershipError || !createdMembership) {
      throw new RegistrationError("Failed to create membership", "internal", membershipError);
    }

    selected = {
      id: createdMembership.id,
      tenantId: org.id,
      tenantName: org.name,
      tenantSlug: org.slug,
      roleName: "Admin",
      isOwner: true,
    };
    memberships = [selected];
    emit("tenant:created", { tenantId: org.id });
  }

  // Sync user's active org
  const { error: syncError } = await dbClient
    .from("users")
    .update({ organization_id: selected.tenantId, updated_at: nowIso() })
    .eq("id", userId);
  if (syncError) throw new RegistrationError("Failed to sync active organization", "internal", syncError);

  return {
    session: {
      token: signTenantToken({ userId, email, tenantId: selected.tenantId }),
      userId,
      tenantId: selected.tenantId,
    },
    memberships,
  };
}

/**
 * Slugify a tenant name for use as a URL slug.
 */
export function slugifyTenant(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
}
