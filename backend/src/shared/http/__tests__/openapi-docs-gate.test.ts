/**
 * Swagger UI is development-only.
 *
 * The OpenAPI document describes every route of a multi-tenant API, so the
 * `/docs` subtree must not exist in production. Its own file because the env
 * is mocked per module: app-hardening.test.ts boots the same app with
 * NODE_ENV=test and asserts the opposite, which is the dev behaviour.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { createTestEnv } from "../../__tests__/test-helpers.js";

vi.mock("../../config.js", () => ({ env: createTestEnv({ NODE_ENV: "production", CORS_ORIGIN: "https://app.example" }) }));
vi.mock("../../database/client.js", () => ({ dbClient: { from: vi.fn() } }));

let app: FastifyInstance;

beforeAll(async () => {
  const { buildApp } = await import("../../../app.js");
  app = await buildApp("auth");
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe("swagger-ui in production", () => {
  it("does not serve the UI", async () => {
    const res = await app.inject({ method: "GET", url: "/docs" });
    expect(res.statusCode).toBe(404);
  });

  it("does not serve the OpenAPI document", async () => {
    const res = await app.inject({ method: "GET", url: "/docs/json" });
    expect(res.statusCode).toBe(404);
  });

  it("still serves the API itself", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
  });
});
