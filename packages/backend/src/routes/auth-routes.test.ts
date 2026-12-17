import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import { config } from "../config.js";
import { authRoutes } from "./auth-routes.js";
import { isAuthConfigured, validateSessionToken, revokeSessionToken } from "../services/auth-service.js";

const COOKIE_NAME = "session_token";

// Monkey-patch config.auth for testing
const origUsername = config.auth.username;
const origPassword = config.auth.password;

function buildServer(): Fastify.FastifyInstance {
  const app = Fastify();
  app.register(cors, { origin: true });
  app.register(cookie);
  // Auth guard — same logic as index.ts
  app.addHook("preHandler", async (req, reply) => {
    if (!isAuthConfigured()) return;
    if (req.url.startsWith("/api/auth/")) return;
    if (req.url.startsWith("/api/pages/")) return;
    if (req.url.startsWith("/api/history/") && req.url.includes("/file/")) return;
    const token = req.cookies[COOKIE_NAME];
    if (!token || !validateSessionToken(token)) {
      return reply.code(401).send({ error: "Authentication required" });
    }
  });
  // A protected route for testing
  app.get("/api/health", async () => ({ status: "ok" }));
  // A static page route (should be unprotected)
  app.get("/api/pages/:userId/:nodeId/:fileName", async () => "<html></html>");
  // A history file route (should be unprotected)
  app.get("/api/history/:userId/file/:hash/*", async () => "<html></html>");
  app.register(authRoutes);
  return app;
}

function extractCookie(res: { headers: Record<string, string> }): string | null {
  const setCookie = res.headers["set-cookie"];
  if (!setCookie) return null;
  // set-cookie can be a single string or an array
  const cookies = Array.isArray(setCookie) ? setCookie : [setCookie];
  for (const c of cookies) {
    const match = c.match(new RegExp(`${COOKIE_NAME}=([^;]+)`));
    if (match) return match[1];
  }
  return null;
}

describe("Auth Routes", () => {
  let app: Fastify.FastifyInstance;

  beforeEach(async () => {
    config.auth.username = "testuser";
    config.auth.password = "testpass123";
    app = buildServer();
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    config.auth.username = origUsername;
    config.auth.password = origPassword;
  });

  // --- Login ---

  it("POST /api/auth/login with correct credentials returns 200 and sets cookie", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "testuser", password: "testpass123" },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.ok, true);
    const cookieVal = extractCookie(res);
    assert.ok(cookieVal, "session_token cookie should be set");
  });

  it("POST /api/auth/login sets httpOnly cookie", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "testuser", password: "testpass123" },
    });
    const setCookie = res.headers["set-cookie"];
    assert.ok(setCookie, "set-cookie header should exist");
    const cookieStr = Array.isArray(setCookie) ? setCookie.join("; ") : setCookie;
    assert.ok(cookieStr.includes("HttpOnly"), "cookie should be HttpOnly");
  });

  it("POST /api/auth/login with wrong password returns 401", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "testuser", password: "wrongpass" },
    });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().error, "Invalid credentials");
  });

  it("POST /api/auth/login with wrong username returns 401", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "wronguser", password: "testpass123" },
    });
    assert.equal(res.statusCode, 401);
  });

  it("POST /api/auth/login with missing username returns 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { password: "testpass123" },
    });
    assert.equal(res.statusCode, 400);
  });

  it("POST /api/auth/login with missing password returns 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "testuser" },
    });
    assert.equal(res.statusCode, 400);
  });

  it("POST /api/auth/login with empty body returns 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: {},
    });
    assert.equal(res.statusCode, 400);
  });

  // --- Auth guard ---

  it("protected route returns 401 without session cookie", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/health",
    });
    assert.equal(res.statusCode, 401);
  });

  it("protected route returns 200 with valid session cookie", async () => {
    // Login first
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "testuser", password: "testpass123" },
    });
    const cookieVal = extractCookie(loginRes);
    assert.ok(cookieVal);

    // Access protected route with cookie
    const res = await app.inject({
      method: "GET",
      url: "/api/health",
      cookies: { [COOKIE_NAME]: cookieVal },
    });
    assert.equal(res.statusCode, 200);
  });

  it("protected route returns 401 with invalid session cookie", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/health",
      cookies: { [COOKIE_NAME]: "fake-token-12345" },
    });
    assert.equal(res.statusCode, 401);
  });

  it("protected route returns 401 with empty session cookie", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/health",
      cookies: { [COOKIE_NAME]: "" },
    });
    assert.equal(res.statusCode, 401);
  });

  // --- Static page routes bypass auth ---

  it("/api/pages route is accessible without auth", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/pages/user1/node1/page.html",
    });
    assert.equal(res.statusCode, 200);
  });

  it("/api/history file route is accessible without auth", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/history/user1/file/abc123/nodes/node1/page.html",
    });
    assert.equal(res.statusCode, 200);
  });

  // --- Auth status ---

  it("GET /api/auth/status returns authenticated: false without cookie", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/auth/status",
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().authenticated, false);
    assert.equal(res.json().authConfigured, true);
  });

  it("GET /api/auth/status returns authenticated: true with valid cookie", async () => {
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "testuser", password: "testpass123" },
    });
    const cookieVal = extractCookie(loginRes);
    assert.ok(cookieVal);

    const res = await app.inject({
      method: "GET",
      url: "/api/auth/status",
      cookies: { [COOKIE_NAME]: cookieVal },
    });
    assert.equal(res.json().authenticated, true);
  });

  // --- Logout ---

  it("POST /api/auth/logout clears session and returns 200", async () => {
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "testuser", password: "testpass123" },
    });
    const cookieVal = extractCookie(loginRes);
    assert.ok(cookieVal);

    // Logout with cookie
    const logoutRes = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      cookies: { [COOKIE_NAME]: cookieVal },
    });
    assert.equal(logoutRes.statusCode, 200);
    assert.equal(logoutRes.json().ok, true);

    // Token should be revoked — protected route should return 401
    const healthRes = await app.inject({
      method: "GET",
      url: "/api/health",
      cookies: { [COOKIE_NAME]: cookieVal },
    });
    assert.equal(healthRes.statusCode, 401, "revoked token should not access protected routes");
  });

  it("POST /api/auth/logout works even without session cookie", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().ok, true);
  });

  // --- Login then access flow ---

  it("full login → access → logout → denied flow works", async () => {
    // 1. Unauthenticated — denied
    const step1 = await app.inject({ method: "GET", url: "/api/health" });
    assert.equal(step1.statusCode, 401);

    // 2. Login
    const step2 = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "testuser", password: "testpass123" },
    });
    assert.equal(step2.statusCode, 200);
    const cookieVal = extractCookie(step2);
    assert.ok(cookieVal);

    // 3. Access with cookie — allowed
    const step3 = await app.inject({
      method: "GET",
      url: "/api/health",
      cookies: { [COOKIE_NAME]: cookieVal },
    });
    assert.equal(step3.statusCode, 200);

    // 4. Logout
    const step4 = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      cookies: { [COOKIE_NAME]: cookieVal },
    });
    assert.equal(step4.statusCode, 200);

    // 5. Same cookie — denied
    const step5 = await app.inject({
      method: "GET",
      url: "/api/health",
      cookies: { [COOKIE_NAME]: cookieVal },
    });
    assert.equal(step5.statusCode, 401);
  });
});

describe("Auth Routes — no auth configured", () => {
  let app: Fastify.FastifyInstance;

  beforeEach(async () => {
    config.auth.username = "";
    config.auth.password = "";
    app = buildServer();
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    config.auth.username = origUsername;
    config.auth.password = origPassword;
  });

  it("protected routes are accessible without auth when auth not configured", async () => {
    const res = await app.inject({ method: "GET", url: "/api/health" });
    assert.equal(res.statusCode, 200);
  });

  it("POST /api/auth/login returns 403 when auth not configured", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "any", password: "any" },
    });
    assert.equal(res.statusCode, 403);
  });

  it("GET /api/auth/status returns authenticated: true, authConfigured: false", async () => {
    const res = await app.inject({ method: "GET", url: "/api/auth/status" });
    assert.equal(res.json().authenticated, true);
    assert.equal(res.json().authConfigured, false);
  });
});
