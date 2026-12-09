import { randomUUID } from "node:crypto";
import { hash } from "bcryptjs";
import { z } from "zod";
import { initConfig } from "../shared/config.js";
import { nowIso } from "../shared/utils/time.js";
import { dbClient } from "../shared/database/client.js";
import { seedDefaultRoles } from "../services/roles/seed.js";

const seederEnvSchema = z.object({
  ADMIN_SEED_EMAIL: z.email().default("admin@example.com"),
  ADMIN_SEED_PASSWORD: z.string().min(8).optional(),
  ADMIN_SEED_DISPLAY_NAME: z.string().min(1).default("Dockier Admin"),
  ADMIN_SEED_ORG_NAME: z.string().min(2).default("Dockier"),
  ADMIN_SEED_ORG_SLUG: z
    .string()
    .min(2)
    .max(63)
    .regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/, "ADMIN_SEED_ORG_SLUG must be lowercase letters, numbers, and hyphens"),
});

type SeederEnv = z.infer<typeof seederEnvSchema>;

function normalizeSlug(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
  return slug.length >= 2 ? slug : "dockier-admin";
}

/**
 * The admin's user id, created on first run.
 *
 * This used to search three places — `profiles`, `users`, and up to 20 pages of
 * Supabase's `auth.admin.listUsers` — because the account lived in Supabase Auth
 * and was mirrored into the other two, so the three could disagree. There is now
 * one table and `users.email` is UNIQUE, which makes it one lookup.
 */
async function resolveUser(seederEnv: SeederEnv): Promise<{ userId: string; wasCreated: boolean }> {
  const email = seederEnv.ADMIN_SEED_EMAIL.toLowerCase();

  const { data: existing, error } = await dbClient
    .from("users")
    .select("id")
    .eq("email", email)
    .maybeSingle();
  if (error) throw error;
  if (existing?.id) return { userId: existing.id, wasCreated: false };

  const { error: insertError } = await dbClient.from("users").insert({
    id: randomUUID(),
    email,
    name: seederEnv.ADMIN_SEED_DISPLAY_NAME,
    organization_id: null,
    // Only when one was supplied. Without it the account signs in by email code,
    // which is the normal path — the seeder used to invent a random password that
    // nobody could ever use, purely because Supabase required one.
    password_hash: seederEnv.ADMIN_SEED_PASSWORD ? await hash(seederEnv.ADMIN_SEED_PASSWORD, 10) : null,
    created_at: nowIso(),
  });
  if (insertError) throw insertError;

  // Re-read rather than trusting the id just generated: a concurrent run would
  // have lost the insert on the UNIQUE index, and this way both runs agree.
  const { data: created, error: reReadError } = await dbClient
    .from("users")
    .select("id")
    .eq("email", email)
    .single();
  if (reReadError || !created) throw reReadError ?? new Error("Could not read back the seeded user");

  return { userId: created.id, wasCreated: true };
}

async function main() {
  await initConfig();

  const seederEnv = seederEnvSchema.parse({
    ...process.env,
    ADMIN_SEED_ORG_SLUG: process.env.ADMIN_SEED_ORG_SLUG
      ? normalizeSlug(process.env.ADMIN_SEED_ORG_SLUG)
      : normalizeSlug(process.env.ADMIN_SEED_ORG_NAME ?? "Dockier"),
  });

  const { userId, wasCreated } = await resolveUser(seederEnv);

  // 1. Upsert organization
  const { data: org, error: orgError } = await dbClient
    .from("organizations")
    .upsert(
      { name: seederEnv.ADMIN_SEED_ORG_NAME, slug: seederEnv.ADMIN_SEED_ORG_SLUG, created_by: userId },
      { onConflict: "slug" },
    )
    .select("id, slug")
    .single();
  if (orgError || !org) throw orgError ?? new Error("Failed to create organization");

  // 2. Upsert membership (owner)
  const { error: membershipError } = await dbClient
    .from("organization_memberships")
    .upsert(
      { organization_id: org.id, user_id: userId, is_owner: true, status: "active" },
      { onConflict: "organization_id,user_id" },
    );
  if (membershipError) throw membershipError;

  // 3. Point the user's active organization at it.
  //
  // There used to be a `profiles` upsert here too. That table existed only to
  // receive a trigger on Supabase's `auth.users`, and nothing in the product ever
  // read it, so it went with the rest of the Supabase auth schema.
  const { error: userError } = await dbClient
    .from("users")
    .update({ organization_id: org.id, updated_at: nowIso() })
    .eq("id", userId);
  if (userError) throw userError;

  // 4. Seed default roles and assign admin role to membership
  const { adminRoleId } = await seedDefaultRoles(org.id);

  const { error: roleAssignError } = await dbClient
    .from("organization_memberships")
    .update({ role_id: adminRoleId })
    .eq("organization_id", org.id)
    .eq("user_id", userId);
  if (roleAssignError) throw roleAssignError;

  // 5. Default workspace — where a project goes when the client sends no
  // X-Workspace-Id. Upsert on the (organization_id, slug) unique index so
  // re-running the seeder does not fail.
  const { error: workspaceError } = await dbClient
    .from("workspaces")
    .upsert(
      { organization_id: org.id, name: "Default", slug: "default", is_default: true, created_by: userId },
      { onConflict: "organization_id,slug" },
    );
  if (workspaceError) throw workspaceError;

  console.log("Admin seeder completed.");
  console.log(`User: ${userId} (${wasCreated ? "created" : "existing"})`);
  console.log(`Organization: ${org.slug} (${org.id})`);
  console.log("Membership role: admin");
  if (!seederEnv.ADMIN_SEED_PASSWORD) {
    console.log("No ADMIN_SEED_PASSWORD set — sign in with the email code at /auth/passwordless/start.");
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : JSON.stringify(error, null, 2);
  console.error(`Admin seeder failed: ${message}`);
  process.exit(1);
});
