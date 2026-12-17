import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { debugTokenRoutes } from "./debug-token-routes.js";

/**
 * GET /api/debug-token issues the DEBUG_TOKEN to authenticated sessions so the
 * in-app "triple-click 关于" shortcut can open /debug?token=... . These tests
 * cover the route logic only (token present / absent / empty); cookie gating
 * is provided by app.ts's global preHandler, not by this plugin.
 */
describe("Debug Token Route", () => {
  let prevToken: string | undefined;

  before(() => {
    prevToken = process.env.DEBUG_TOKEN;
  });

  after(() => {
    if (prevToken === undefined) {
      delete process.env.DEBUG_TOKEN;
    } else {
      process.env.DEBUG_TOKEN = prevToken;
    }
  });

  it("returns the configured DEBUG_TOKEN when set", async () => {
    process.env.DEBUG_TOKEN = "test1234";
    const app = Fastify();
    void app.register(debugTokenRoutes);
    await app.ready();
    try {
      const res = await app.inject({ method: "GET", url: "/api/debug-token" });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { token: "test1234" });
    } finally {
      await app.close();
    }
  });

  it("returns { token: null } when DEBUG_TOKEN is unset", async () => {
    delete process.env.DEBUG_TOKEN;
    const app = Fastify();
    void app.register(debugTokenRoutes);
    await app.ready();
    try {
      const res = await app.inject({ method: "GET", url: "/api/debug-token" });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { token: null });
    } finally {
      await app.close();
    }
  });

  it("returns { token: null } when DEBUG_TOKEN is empty string", async () => {
    process.env.DEBUG_TOKEN = "";
    const app = Fastify();
    void app.register(debugTokenRoutes);
    await app.ready();
    try {
      const res = await app.inject({ method: "GET", url: "/api/debug-token" });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { token: null });
    } finally {
      await app.close();
    }
  });
});
