import type { FastifyInstance } from "fastify";
import {
  validateCredentials,
  createSessionToken,
  validateSessionToken,
  revokeSessionToken,
  isAuthConfigured,
} from "../services/auth-service.js";

const COOKIE_NAME = "session_token";
const COOKIE_MAX_AGE = 7 * 24 * 3600; // 7 days in seconds

export async function authRoutes(app: FastifyInstance): Promise<void> {
  // POST /api/auth/login
  app.post("/api/auth/login", async (req, reply) => {
    const body = req.body as { username?: string; password?: string } | undefined;

    if (!body?.username || !body?.password) {
      req.log.warn({ username: body?.username, has_password: !!body?.password }, "auth: login missing username or password");
      return reply.code(400).send({ error: "Username and password are required" });
    }

    if (!isAuthConfigured()) {
      req.log.warn("auth: login attempted but auth not configured");
      return reply.code(403).send({ error: "Authentication is not configured" });
    }

    if (!validateCredentials(body.username, body.password)) {
      req.log.warn({ username: body.username }, "auth: login failed — invalid credentials");
      return reply.code(401).send({ error: "Invalid credentials" });
    }

    const token = createSessionToken();
    reply.setCookie(COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: COOKIE_MAX_AGE,
    });

    req.log.info("auth: login successful");
    return { ok: true };
  });

  // POST /api/auth/logout
  app.post("/api/auth/logout", async (req, reply) => {
    const token = req.cookies[COOKIE_NAME];
    if (token) {
      revokeSessionToken(token);
    }
    reply.clearCookie(COOKIE_NAME, { path: "/" });
    return { ok: true };
  });

  // GET /api/auth/status
  app.get("/api/auth/status", async (req, reply) => {
    if (!isAuthConfigured()) {
      return { authenticated: true, authConfigured: false };
    }

    const token = req.cookies[COOKIE_NAME];
    const authenticated = !!token && validateSessionToken(token);
    return { authenticated, authConfigured: true };
  });
}
