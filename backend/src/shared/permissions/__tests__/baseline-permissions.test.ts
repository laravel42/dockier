/**
 * `BASELINE_PERMISSIONS` is merged into every role on create and update, AFTER
 * the "cannot assign permissions you do not possess" escalation check — so a
 * key listed here is held by a custom role with no permissions at all.
 *
 * `credential:view` used to be one, and it gates the git connection routes: the
 * repo picker, the branch list, and the whole project Overview before those
 * moved to `project:view`. This pins it out, and pins that both default
 * templates grant it explicitly — which is why removing it from the baseline
 * leaves Admin and Member untouched.
 */
import { describe, it, expect } from "vitest";
import { BASELINE_PERMISSIONS, PERMISSIONS, withBaselinePermissions } from "../constants.js";
import { DEFAULT_ROLE_TEMPLATES, SYSTEM_ROLE_KEYS } from "../role-templates.js";

describe("BASELINE_PERMISSIONS", () => {
  it("grants role:view and nothing else", () => {
    expect(BASELINE_PERMISSIONS).toEqual([PERMISSIONS.ROLE_VIEW]);
  });

  it("does not hand a permissionless role the organization's git credentials", () => {
    expect(withBaselinePermissions([])).not.toContain(PERMISSIONS.CREDENTIAL_VIEW);
  });

  it("keeps what the caller asked for, without duplicating the baseline", () => {
    expect(withBaselinePermissions([PERMISSIONS.PROJECT_VIEW, PERMISSIONS.ROLE_VIEW]))
      .toEqual([PERMISSIONS.ROLE_VIEW, PERMISSIONS.PROJECT_VIEW]);
  });
});

describe("default templates", () => {
  for (const systemKey of [SYSTEM_ROLE_KEYS.ADMIN, SYSTEM_ROLE_KEYS.MEMBER]) {
    it(`${systemKey} grants credential:view on its own, not through the baseline`, () => {
      const template = DEFAULT_ROLE_TEMPLATES.find((t) => t.systemKey === systemKey)!;
      expect(template.permissions).toContain(PERMISSIONS.CREDENTIAL_VIEW);
    });

    it(`${systemKey} grants project:view, which the repo routes now need`, () => {
      const template = DEFAULT_ROLE_TEMPLATES.find((t) => t.systemKey === systemKey)!;
      expect(template.permissions).toContain(PERMISSIONS.PROJECT_VIEW);
    });
  }
});
