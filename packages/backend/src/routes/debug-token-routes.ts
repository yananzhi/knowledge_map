import type { FastifyPluginCallback } from "fastify";

/**
 * GET /api/debug-token -> { token: string | null }
 *
 * Issues the DEBUG_TOKEN to already-authenticated sessions, so the in-app
 * "triple-click 关于" shortcut can open /debug?token=... without the user
 * typing the secret. The path is deliberately NOT under /api/debug/ - that
 * prefix is exempt from cookie auth (see app.ts preHandler, which skips
 * /api/debug/*); this endpoint must stay cookie-gated so only logged-in users
 * receive the token. The debug endpoints are read-only, so handing the token
 * to an authenticated user is an acceptable convenience.
 *
 * Returns { token: null } when DEBUG_TOKEN is unset/empty - the caller (frontend)
 * then knows the dashboard is disabled and can show a hint instead of opening a
 * dead /debug page.
 */
export const debugTokenRoutes: FastifyPluginCallback = (app, _opts, done) => {
  app.get("/api/debug-token", async () => {
    const token = process.env.DEBUG_TOKEN;
    return { token: token && token.length > 0 ? token : null };
  });
  done();
};
