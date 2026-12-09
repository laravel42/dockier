-- Link a `public.users` row to its Neon Auth identity.
--
-- Neon Auth (Managed Better Auth) keeps credentials and sessions in the
-- `neon_auth` schema on this same branch, and its user id arrives as the `sub`
-- claim of the JWT it issues. This column stores that subject so sign-in can
-- find the account by it.
--
-- Deliberately NOT reusing `users.id` for the Neon subject. That is the mistake
-- migration 0100 undid: `users.id` was inherited from Supabase's `auth.users`,
-- which left two systems owning the same identifier and four foreign keys
-- (`organizations.created_by`, `organization_memberships.user_id`,
-- `workspaces.created_by`, `project_activity.user_id`) pointing at an id this
-- product did not control. `users.id` stays ours; this is a second, nullable
-- key alongside it.
--
-- NULL means "no Neon identity linked yet" and is the normal state for the demo
-- user, for an account created by an administrator through `POST /users`, and
-- for anyone who has not signed in since Neon Auth was enabled.
ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_subject TEXT;

-- One Neon identity maps to at most one account. Without this, a race between
-- two concurrent first sign-ins could link the same subject to two rows, and
-- the second would silently shadow the first. Partial, because NULL is common
-- and a plain UNIQUE would still allow many NULLs but index them for nothing.
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_auth_subject
  ON users (auth_subject)
  WHERE auth_subject IS NOT NULL;

COMMENT ON COLUMN users.auth_subject IS
  'Neon Auth `sub` claim for this account. NULL until the person signs in through Neon Auth. Never used as a foreign key: users.id is this product''s own identifier.';
