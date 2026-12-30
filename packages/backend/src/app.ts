/**
 * Fastify app factory — shared between server mode (index.ts) and
 * Electron fork mode (server-main.ts).
 *
 * All route registration, plugin setup, and auth guard live here.
 * The caller is responsible for calling app.listen() after createApp()
 * returns, as well as any post-listen setup (data migration, cleanup).
 */

import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import { config } from "./config.js";
import { MapService } from "./services/map-service.js";
import { mapRoutes } from "./routes/map.js";
import { chatRoutes } from "./routes/chat.js";
import { configRoutes } from "./routes/config.js";
import { quizRoutes } from "./routes/quiz.js";
import { wrongbookRoutes } from "./routes/wrongbook.js";
import { pageRoutes } from "./routes/pages.js";
import { pageAssetRoutes } from "./routes/page-assets.js";
import { PAGE_ASSET_PREFIX } from "@knowledge-world/shared";
import { pageImportRoutes } from "./routes/page-import-routes.js";
import { noteRoutes } from "./routes/note-routes.js";
import { searchRoutes } from "./routes/search-routes.js";
import { replayRoutes } from "./routes/replay-routes.js";
import { shareRoutes } from "./routes/share.js";
import { historyRoutes } from "./routes/history-routes.js";
import { authRoutes } from "./routes/auth-routes.js";
import { traceRoutes } from "./routes/trace-routes.js";
import { profileRoutes } from "./routes/profile.js";
import { learningPlanRoutes } from "./routes/learning-plan-routes.js";
import { buildInfoRoutes } from "./routes/build-info-routes.js";
import { debugTokenRoutes } from "./routes/debug-token-routes.js";
import { debugRoutes } from "./routes/debug-routes.js";
import { batchControlRoutes } from "./routes/batch-control-routes.js";
import { selfcheckRoutes } from "./routes/selfcheck-routes.js";
import { batchQueryRoutes } from "./routes/batch-query-routes.js";
import { skillsRoutes } from "./routes/skills-routes.js";
import { dependencyGraphRoutes } from "./routes/dependency-graph-routes.js";
import { viewStateRoutes } from "./routes/view-state-routes.js";
import { noteOutlineStateRoutes } from "./routes/note-outline-state-routes.js";
import { selectionPromptsRoutes } from "./routes/selection-prompts-routes.js";
import { mcpPageRoutes } from "./routes/mcp-page-routes.js";
import { mcpBatchRoutes } from "./routes/mcp-batch-routes.js";
import { mapManagementRoutes } from "./routes/map-management.js";
import { registerMapScopeHook, rewriteExplicitMapRequest } from "./routes/request-scope.js";
import { ensureTransferHandlers } from "./services/map-transfer/transfer-service.js";
import { validateSessionToken, isAuthConfigured } from "./services/auth-service.js";

export interface CreateAppOptions {
  /** Root data directory containing per-user subdirectories */
  dataDir: string;
}

/**
 * Create and configure a Fastify instance with all routes registered,
 * but NOT yet listening on a port.
 *
 * The returned app is ready for `app.listen()` and post-listen setup
 * (data migration, periodic cleanup).
 */
export async function createApp(options: CreateAppOptions): Promise<FastifyInstance> {
  const { dataDir } = options;

  const app = Fastify({
    logger: true,
    bodyLimit: 50 * 1024 * 1024, // 50 MB — large manifests from full-map export
    // 显式地图地址（/api/users/{uuid}/maps/{mapId}/…）改写到同一套旧路由；
    // 真实 userId/mapId 由 scope hook 从 raw URL 读回。
    rewriteUrl: rewriteExplicitMapRequest,
  });

  // Create a shared MapService singleton so that withWriteLock's per-user
  // serialization works across all route modules (fixes P1-6: multiple
  // MapService instances had independent writeLocks Maps, making locks
  // ineffective across route files).
  const sharedMapService = new MapService(dataDir);
  app.decorate("mapService", sharedMapService);
  // F07/F08：把 copy/move/copy-undo/move-undo 注册进 I03 预览协议。
  ensureTransferHandlers();

  await app.register(cors, { origin: true });
  await app.register(cookie);

  // Collect raw ZIP upload bodies as a Buffer for the share import/preview routes.
  // (Fastify only parses content types with a registered parser; without this the
  // application/zip body returns 415.)
  app.addContentTypeParser(
    "application/zip",
    { parseAs: "buffer" },
    (_req, body, done) => {
      done(null, body);
    },
  );

  // Auth guard — protect all /api/* routes (except auth endpoints and static page routes)
  app.addHook("preHandler", async (req, reply) => {
    // Skip if auth not configured
    if (!isAuthConfigured()) return;

    // Skip auth endpoints (must be reachable without authentication)
    if (req.url.startsWith("/api/auth/")) return;

    // Skip static page routes (loaded by iframes which cannot send cookies cross-origin)
    if (req.url.startsWith("/api/pages/")) return;
    if (req.url.startsWith(PAGE_ASSET_PREFIX)) return;
    if (req.url.startsWith("/api/history/") && req.url.includes("/file/")) return;

    // Debug dashboard uses its own token guard (DEBUG_TOKEN), not the session
    // cookie — it may be opened without an app login. The token check lives in
    // debug-routes.ts; here we only skip the cookie requirement.
    if (req.url.startsWith("/api/debug/")) return;

    // Check session cookie
    const token = req.cookies.session_token;
    if (!token || !validateSessionToken(token)) {
      return reply.code(401).send({ error: "Authentication required" });
    }
  });

  app.get("/api/health", async () => {
    return { status: "ok", timestamp: new Date().toISOString() };
  });

  // 地图范围适配（I06）：必须早于所有业务路由注册。只接管登记了
  // `config.mapScope` 的路由；未登记路由行为不变（迁移完成前仍是旧布局）。
  await registerMapScopeHook(app, dataDir);

  await app.register(mapRoutes);
  await app.register(mapManagementRoutes, { dataDir });
  await app.register(chatRoutes);
  await app.register(configRoutes);
  await app.register(quizRoutes);
  await app.register(wrongbookRoutes);
  await app.register(pageRoutes);
  await app.register(pageAssetRoutes);
  await app.register(pageImportRoutes);
  await app.register(noteRoutes);
  await app.register(searchRoutes);
  await app.register(shareRoutes);
  await app.register(historyRoutes);
  await app.register(profileRoutes);
  await app.register(learningPlanRoutes);
  await app.register(authRoutes);
  await app.register(traceRoutes);
  await app.register(buildInfoRoutes);
  // Issues DEBUG_TOKEN to authenticated sessions for the in-app triple-click
  // shortcut. Path is /api/debug-token (NOT /api/debug/*) so the cookie auth
  // preHandler above still applies - only logged-in users get the token.
  await app.register(debugTokenRoutes);
  // Debug dashboard routes — registered after MapService is decorated above.
  // Token-guarded (DEBUG_TOKEN); exempt from cookie auth in the preHandler.
  await app.register(debugRoutes);
  // Batch control routes (S12b) — pause/step/rerun write ops. Same token guard +
  // /api/debug/ cookie exemption, but separate file (write semantics, not read-only).
  await app.register(batchControlRoutes);
  // 自检 L3 Debug 入口 — POST 运行自检并投进新聊天 Session（写语义，独立文件）。
  // 同 token guard + /api/debug/ cookie 豁免。
  await app.register(selfcheckRoutes);
  // Batch query route (A) — 只读进度快照，供前端面板轮询 Skill 后台 Job。
  // 非 debug 路由：普通用户鉴权即可，无需 DEBUG_TOKEN。
  await app.register(batchQueryRoutes);
  // M10：用户 Skill 管理（列表/读/新建/覆盖/删除）。非 debug 路由，继承全局 cookie guard；
  // desktop 与 server 都走 HttpTransport ⇒ 天然双模式可用，零 IPC。
  await app.register(skillsRoutes);
  // 内置学习知识依赖图（后端 MVP）：GET/PUT 全图 + YAML 持久化 + git 快照；
  // desktop 与 server 都走 HttpTransport ⇒ 天然双模式可用，零 IPC。
  await app.register(dependencyGraphRoutes);
  // 跨端视图状态同步（view-state）：普通用户鉴权即可，无需 DEBUG_TOKEN；
  // desktop 与 server 都走 HttpTransport ⇒ 天然双模式可用，零 IPC。
  await app.register(viewStateRoutes);
  // 笔记大纲折叠状态：后端进程内存（不落盘），按 userId + noteUid 共享。
  await app.register(noteOutlineStateRoutes);
  await app.register(selectionPromptsRoutes);
  await app.register(mcpPageRoutes);
  await app.register(mcpBatchRoutes);

  if (config.enableReplayApi) {
    await app.register(replayRoutes);
  }

  return app;
}
