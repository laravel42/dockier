import { describe, it, expect, vi } from "vitest";
import { TEST_JWT_SECRET } from "../../../../shared/__tests__/test-helpers.js";

vi.mock("../../../../shared/config.js", () => ({
  env: {
    NODE_ENV: "test",
    PORT: 4000,
    SERVICE_NAME: "gateway",
    SUPABASE_URL: "https://test.supabase.co",
    SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test_key_minimum_length",
    SUPABASE_SECRET_KEY: "sb_secret_test_key_minimum_length_value",
    JWT_SECRET: TEST_JWT_SECRET,
    CORS_ORIGIN: "*",
  },
}));

import { DEFAULT_SYSTEM_CUSTOM_RULES, systemRuleUuid } from "../seed-custom-rules.js";
import { runCustomRulesOnContent } from "../scan-analysis.js";

describe("DEFAULT_SYSTEM_CUSTOM_RULES", () => {
  it("defines built-in rules with valid regex patterns", () => {
    expect(DEFAULT_SYSTEM_CUSTOM_RULES).toHaveLength(34);

    for (const rule of DEFAULT_SYSTEM_CUSTOM_RULES) {
      expect(rule.ruleId.startsWith("custom.")).toBe(true);
      expect(systemRuleUuid(rule.ruleId)).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
      expect(() => new RegExp(rule.pattern, "gi")).not.toThrow();
      expect(rule.extensions.length).toBeGreaterThan(0);
    }
  });

  it("reports no finding on the opening line of an ordinary PHP file", () => {
    // Regression: custom.cmd.backtick had no opening anchor and `[^`]` crosses
    // newlines, so any PHP file with a $var and a later backtick matched from
    // byte 0 and was reported as a command-execution hit on its `<?php` line.
    const php = [
      "<?php",
      "namespace App\\Models;",
      "// prefiere `config()` antes que `env()`",
      "class User extends Model {",
      "    protected $fillable = ['name'];",
      "    public function q($id) {",
      '        return DB::select("SELECT `id` FROM `users` WHERE id = ?", [$id]);',
      "    }",
      "}",
    ].join("\n");

    const findings = runCustomRulesOnContent("app/Models/User.php", php, DEFAULT_SYSTEM_CUSTOM_RULES);
    expect(findings.filter((f) => f.startLine === 1)).toEqual([]);
  });

  it("does not read a backtick quote in a comment as the backtick operator", () => {
    const php = [
      "<?php",
      "// bytes out from under it. `assets:gc-stale-uploads` reaps the",
      "# usa `php artisan migrate` antes de desplegar",
      "/** `Foo::bar()` devuelve null */",
      " * `assets:gc-stale-uploads` reaps the stale rows.",
      "$x = 1; // corre `ls` a mano si hace falta",
      '$msg = "Hazlo asi. `composer install`";',
    ].join("\n");

    const findings = runCustomRulesOnContent("app/Assets.php", php, DEFAULT_SYSTEM_CUSTOM_RULES);
    expect(findings.filter((f) => f.ruleId === "custom.cmd.backtick")).toEqual([]);
  });

  it("still flags the PHP backtick operator, on its own line", () => {
    const php = "<?php\n$name = 'x';\n$out = `ls -la /tmp`;\n";
    const findings = runCustomRulesOnContent("app/Bad.php", php, DEFAULT_SYSTEM_CUSTOM_RULES);
    expect(findings.filter((f) => f.ruleId === "custom.cmd.backtick").map((f) => f.startLine)).toEqual([3]);
  });

  it("includes a mix of severities", () => {
    const severities = new Set(DEFAULT_SYSTEM_CUSTOM_RULES.map((rule) => rule.severity));
    expect(severities.has("error")).toBe(true);
    expect(severities.has("warning")).toBe(true);
  });
});
