import { describe, expect, it } from "vitest";
import { generateNginxConfig } from "../domain/nginx-generator.js";
import type { SecurityRuleResponse } from "../domain/network.js";

const rule = (name: string, path: string | null): SecurityRuleResponse =>
  ({
    id: "11111111-2222-4333-8444-555555555555",
    name,
    path,
    credentials: [{ username: "admin", password: "$2a$10$abcdefghijklmnopqrstuv" }],
  }) as unknown as SecurityRuleResponse;

const rootBlockOf = (rules: SecurityRuleResponse[]) => {
  const { serverConfig } = generateNginxConfig({
    appName: "demo",
    containerPort: 8080,
    securityRules: rules,
    redirectRules: [],
  });
  return { serverConfig, rootBlock: serverConfig.slice(serverConfig.indexOf("    location / {")) };
};

/**
 * The generator used to recover the root rule's directives from its own rendered
 * text with `line.includes("location ")`, so the rule NAME decided the structure.
 * A whole-site rule called "Staging location /admin" produced a root block holding
 * auth_basic_user_file with no auth_basic — nginx then applies no challenge, while
 * the rule list and the activity log still report Basic Auth as active.
 */
describe("generateNginxConfig — whole-site Basic Auth survives any rule name", () => {
  it("emits both directives for an ordinary whole-site rule", () => {
    const { rootBlock } = rootBlockOf([rule("Staging", null)]);
    expect(rootBlock).toContain('auth_basic "Staging";');
    expect(rootBlock).toContain("auth_basic_user_file");
  });

  it("emits both directives when the rule name contains \"location \"", () => {
    const { rootBlock } = rootBlockOf([rule("Staging location /admin", null)]);
    expect(rootBlock).toContain('auth_basic "Staging location /admin";');
    expect(rootBlock).toContain("auth_basic_user_file");
  });

  it("never emits a user file without its challenge", () => {
    for (const name of ["Staging", "Staging location /admin", "location ", 'weird " quote']) {
      const { rootBlock } = rootBlockOf([rule(name, null)]);
      expect(
        rootBlock.includes("auth_basic_user_file") === /auth_basic "/.test(rootBlock),
        `rule name ${JSON.stringify(name)} produced a half-configured root block`,
      ).toBe(true);
    }
  });

  it("leaves the root block unprotected for a path-scoped rule", () => {
    const { serverConfig, rootBlock } = rootBlockOf([rule("Admin area", "/admin")]);
    expect(rootBlock).not.toContain("auth_basic");
    expect(serverConfig).toContain("location /admin {");
    expect(serverConfig).toContain('auth_basic "Admin area";');
  });

  it("keeps one challenge when two whole-site rules exist, which nginx requires", () => {
    const { rootBlock } = rootBlockOf([rule("First", null), rule("Second", null)]);
    expect(rootBlock.match(/auth_basic "/g)).toHaveLength(1);
    expect(rootBlock).toContain('auth_basic "First";');
  });
});
