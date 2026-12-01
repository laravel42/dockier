import { describe, expect, it, vi } from "vitest";

/**
 * The masked readers are the project:view half of a deliberate split: plaintext
 * lives behind /env/reveal and /wp-config/reveal, which require project:manage.
 * Both maskers used to decide per physical line and fall through to `return line`,
 * so a value the recogniser did not understand was echoed in full to a viewer.
 */

let storedPlaintext = "";

vi.mock("../../../shared/supabase/client.js", () => {
  const row = { encrypted_content: "ct", iv: "iv", auth_tag: "tag" };
  const chain: Record<string, unknown> = {};
  for (const m of ["from", "select", "eq", "order", "limit"]) chain[m] = () => chain;
  chain.maybeSingle = async () => ({ data: row, error: null });
  chain.single = async () => ({ data: row, error: null });
  return { supabaseAdmin: chain };
});

vi.mock("../../../shared/auth/crypto.js", () => ({
  encrypt: () => ({ encrypted: "ct", iv: "iv", authTag: "tag" }),
  decrypt: () => storedPlaintext,
}));

const { getMaskedEnv } = await import("../domain/env.js");
const { getMaskedWpConfig } = await import("../domain/wp-config.js");

const params = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  projectId: "22222222-2222-4222-8222-222222222222",
};

describe("getMaskedEnv", () => {
  it("discloses no line of a multi-line value", async () => {
    storedPlaintext = [
      "API_KEY=single",
      'PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----',
      "MIIBOgIBAAJBAKxSECRETBODYaaaaaaaaaaaaaaaaaaaaaa",
      "bbbbSECRETBODYbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      '-----END RSA PRIVATE KEY-----"',
      "",
    ].join("\n");

    const { content } = await getMaskedEnv(params);

    expect(content).not.toContain("SECRETBODY");
    expect(content).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(content).not.toContain("END RSA PRIVATE KEY");
    expect(content).not.toContain("single");
    // The names are what this endpoint owes its caller.
    expect(content).toContain("API_KEY=");
    expect(content).toContain("PRIVATE_KEY=");
  });

  it("masks every value in an ordinary single-line file", async () => {
    storedPlaintext = "# comment\nA=1\nB=two\n\nC=three\n";
    const { content } = await getMaskedEnv(params);
    for (const value of ["1", "two", "three"]) {
      expect(content.split("\n").some((l) => l.endsWith(`=${value}`))).toBe(false);
    }
    expect(content).toContain("A=");
    expect(content).toContain("C=");
  });

  it("reports a missing file rather than inventing content", async () => {
    storedPlaintext = "";
    const { content, exists } = await getMaskedEnv(params);
    expect(exists).toBe(true);
    expect(content).toBe("");
  });
});

describe("getMaskedWpConfig", () => {
  it("withholds secrets outside the old allowlist, including wrapped and expression values", async () => {
    storedPlaintext = [
      "<?php",
      "// Database",
      "define( 'DB_PASSWORD', 'dbpass' );",
      "define( 'DB_CHARSET', 'utf8mb4' );",
      "define( 'SMTP_PASS', 'smtp-SECRET' );",
      "define( 'AS3CF_SETTINGS', serialize( array( 'secret-access-key' => 'aws-SECRET' ) ) );",
      "define(",
      "  'NONCE_SALT', 'wrapped-SECRET'",
      ");",
      "$table_prefix = 'wp_';",
      "require_once ABSPATH . 'wp-settings.php';",
      "",
    ].join("\n");

    const { content } = await getMaskedWpConfig(params);

    expect(content).not.toContain("SECRET");
    expect(content).not.toContain("dbpass");
    // Shape a viewer needs stays readable.
    expect(content).toContain("<?php");
    expect(content).toContain("// Database");
    expect(content).toContain("DB_PASSWORD");
    expect(content).toContain("SMTP_PASS");
    expect(content).toContain("$table_prefix = 'wp_';");
    expect(content).toContain("require_once");
    // A known non-secret keeps its value.
    expect(content).toContain("'utf8mb4'");
  });

  it("redacts a line it cannot classify instead of echoing it", async () => {
    storedPlaintext = "$custom_secret = 'leaked-SECRET';\n";
    const { content } = await getMaskedWpConfig(params);
    expect(content).not.toContain("leaked-SECRET");
    expect(content).toContain("// [redacted]");
  });
});
