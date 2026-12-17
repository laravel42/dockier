import { describe, it, expect } from "vitest";
import { assertSecureBridgeUrl } from "../load-cloudflare-secrets.js";

describe("assertSecureBridgeUrl", () => {
  it.each([
    "https://dockier-secrets-bridge.example.workers.dev",
    "https://secrets.example.com/env",
    "http://localhost:8787",
    "http://127.0.0.1:8787/",
  ])("accepts %s", (url) => {
    expect(() => assertSecureBridgeUrl(url)).not.toThrow();
  });

  it.each([
    "http://dockier-secrets-bridge.example.workers.dev",
    "http://localhost.evil.example.com",
    "ftp://secrets.example.com",
    "not a url",
  ])("rejects %s", (url) => {
    expect(() => assertSecureBridgeUrl(url)).toThrow();
  });
});
