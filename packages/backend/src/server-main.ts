/**
 * Electron fork entry point — starts Fastify HTTP server as a child process
 * managed by the Electron main process.
 *
 * Lifecycle protocol (via Node IPC):
 *   1. On successful listen:  process.send({ type: "ready", port })
 *   2. On listen failure:     process.send({ type: "error", code, message, port })
 *   3. On parent "shutdown":   process.on("message") → app.close() → process.exit(0)
 *   4. On parent disconnect:  process.on("disconnect") → app.close() → process.exit(0)
 *
 * This file can also be run standalone (`npx tsx src/server-main.ts`) for
 * development testing — process.send() calls are guarded with a type check.
 */

import fastifyStatic from "@fastify/static";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { config } from "./config.js";
import { createApp } from "./app.js";
import { runStartupMaintenance } from "./services/knowledge-maps/startup-maintenance.js";
import { resolveSharedSettingsForUser } from "./services/knowledge-maps/request-scope.js";
import { detectUserLayout } from "./services/knowledge-maps/layout-migration.js";
import { startPeriodicCleanup, type CleanupHandle } from "./services/tmp-cleanup-service.js";
import { initSeedData, resolveSeedDir } from "./services/seed-service.js";
import { syncSeedToUserDir } from "./services/knowledge-seed-service.js";
import { resolveBuiltinKnowledgeDir } from "./services/builtin-knowledge-service.js";
import { ensurePlaywrightRuntime } from "./services/playwright-runtime.js";
import { installFatalHandlers } from "./services/fatal-error-handler.js";
import { startConcurrencyRuntime } from "./services/concurrency/startup.js";
import { retryPendingSnapshots } from "./services/git-pending-snapshots.js";
import { resumeAllBatches } from "./agents/orchestrator/resume.js";
import type { MapService } from "./services/map-service.js";

// Playwright's registry reads PLAYWRIGHT_BROWSERS_PATH at module load time.
// Resolve the project-local browser runtime before any dynamic import("playwright").
ensurePlaywrightRuntime();

let cleanupHandle: CleanupHandle | null = null;

const app = await createApp({ dataDir: config.dataDir });

// ---------------------------------------------------------------------------
// Fatal error handlers — Case C9 (见 docs/架构/并发互斥状态机与异常分析.md).
// Installed as early as possible (right after `app` exists) so ANY uncaught
// exception / unhandledRejection during seed, migration, listen, or runtime
// is logged + triggers graceful shutdown — instead of silently crashing the
// process. Without these, a fatal error severs in-flight SSE turns without
// terminal events and wipes the in-memory lock state with no log trail.
// `gracefulShutdown` is a hoisted function declaration, so it is safe to
// reference here even though it is defined further down.
// ---------------------------------------------------------------------------
installFatalHandlers({
  onFatal: () => {
    // Run graceful shutdown with a non-zero exit code so the supervisor
    // (Electron main / process manager) distinguishes a fatal crash from a
    // clean IPC shutdown and restarts the backend.
    void gracefulShutdown(1);
  },
});

// Concurrency runtime: ownership + journal recovery must finish before seeding,
// maintenance or serving (design §4.2). Failure aborts startup loudly.
try {
  const runtime = await startConcurrencyRuntime(config.dataDir);
  if (runtime.recovery.failed.length > 0 || runtime.recovery.isolatedMaps.length > 0) {
    app.log.warn({ recovery: runtime.recovery }, "concurrency runtime started with isolated/failed maps");
  }
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  app.log.error({ err }, "concurrency runtime startup failed");
  if (typeof process.send === "function") {
    process.send({ type: "error", code: "CONCURRENCY_RUNTIME", message, port: config.port });
  }
  await app.close().catch(() => undefined);
  process.exit(1);
}

// Seed data initialization: populate default user on first run
const seedDir = resolveSeedDir();
if (seedDir && (await detectUserLayout(config.dataDir, "default")) === "absent") {
  const seeded = await initSeedData("default", config.dataDir, seedDir);
  if (seeded) {
    app.log.info({ seedDir }, "seed data initialized for default user");
  }
}

// ---------------------------------------------------------------------------
// 内置依赖图 seed 同步（D1 目录方案）
//
// knowledge/ 是随包发布的**只读 seed**；用户工作区是
// `data/{userId}/dependency-graph/`。这里在**启动时**把 seed 同步过去：
//   · 用户目录为空 ⇒ 全部拷贝（初始化）
//   · 用户未改过 ⇒ 静默更新到新版 seed
//   · 用户改过   ⇒ 不覆盖，只记 pending 提示（合并动作待实现，见 plan/todo.md）
//
// 必须在启动时做（不能让 LLM 工具自己去初始化）：工具读的是用户工作区，
// 若这里没同步，首次调用会查不到任何前置。同步完成后设置
// BUILTIN_KNOWLEDGE_USER_DIR，loadBuiltinKnowledge() 据此改读用户工作区。
// ---------------------------------------------------------------------------
{
  const knowledgeSeedDir = resolveBuiltinKnowledgeDir();
  // 共享依赖树随布局：V1 在 `<space>/settings/dependency-graph`，旧布局在 `<root>/default/dependency-graph`。
  const settings = await resolveSharedSettingsForUser(config.dataDir, "default");
  const knowledgeUserDir = path.join(settings.dataDir, settings.dirKey, "dependency-graph");
  if (knowledgeSeedDir) {
    try {
      const sync = await syncSeedToUserDir(knowledgeSeedDir, knowledgeUserDir);
      if (sync.copied.length + sync.updated.length > 0) {
        app.log.info(
          { copied: sync.copied.length, updated: sync.updated.length, modified: sync.modified.length },
          "builtin knowledge seed synced",
        );
      }
      if (sync.modified.length > 0) {
        // 只提示，不合并（合并计划交给 LLM，见 plan/todo.md P1）
        app.log.warn(
          { files: sync.modified },
          "builtin knowledge seed 有新版本，但用户改动过这些文件，已保留用户版本（待提示合并）",
        );
      }
      process.env.BUILTIN_KNOWLEDGE_USER_DIR = knowledgeUserDir;
    } catch (err) {
      // seed 同步失败不应阻断启动：loadBuiltinKnowledge 会回落到 seed 目录
      app.log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "builtin knowledge seed sync failed; falling back to seed dir",
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Serve frontend static files (Electron desktop mode only)
//
// In Electron mode, the BrowserWindow loads index.html via loadFile(), but
// browser/LAN users need the same frontend served over HTTP. This registers
// @fastify/static to serve the frontend dist directory, with an SPA fallback
// that returns index.html for any non-API GET request.
// This block only runs in server-main.ts (Electron fork entry), not in
// index.ts (standalone server mode) — server mode uses Vite dev server or
// nginx for frontend delivery.
// ---------------------------------------------------------------------------

const frontendDistPath = resolveFrontendDistPath();
if (frontendDistPath) {
  await app.register(fastifyStatic, {
    root: frontendDistPath,
    prefix: "/",
    wildcard: false,
  });

  // Cache the index.html content for SPA fallback (avoid fs.readFileSync on every request)
  const indexHtmlPath = path.join(frontendDistPath, "index.html");
  const indexHtmlContent = fs.readFileSync(indexHtmlPath, "utf-8");

  // SPA fallback: non-API GET requests return index.html so that client-side
  // routing works correctly in the browser.
  app.setNotFoundHandler((request, reply) => {
    if (request.method === "GET" && !request.url.startsWith("/api")) {
      return reply.type("text/html").send(indexHtmlContent);
    }
    return reply.code(404).send({
      message: `Route ${request.method}:${request.url} not found`,
      error: "Not Found",
      statusCode: 404,
    });
  });
}

// Eager data maintenance MUST finish before listening/ready (design §4.2):
// business upgrades -> legacy layout migration (V0->V1) -> per-map upgrades.
// Serving during migration lets requests bind to the legacy layout while the
// V1 copy is being created (observed race in packaged E2E delete/import).
await app.ready();
try {
  const result = await runStartupMaintenance(config.dataDir);
  const summary = {
    removedStaging: result.removedStaging.length,
    legacyUpgrades: result.legacyUpgrades.filter((r) => r.success && r.fromVersion !== r.toVersion),
    layoutMigrations: result.layoutMigrations.statuses.length,
    layoutSkipped: result.layoutMigrations.skipped,
    mapUpgrades: result.mapUpgrades.filter((r) => r.success && r.fromVersion !== r.toVersion),
  };
  app.log.info(summary, "data maintenance completed");
} catch (err) {
  app.log.error({ err }, "data maintenance failed on startup");
}

// Periodic cleanup of _tmp/ directories (runs once after maintenance, then hourly)
cleanupHandle = startPeriodicCleanup(config.dataDir);

// ---------------------------------------------------------------------------
// Listen — notify parent process of success or failure
// ---------------------------------------------------------------------------

try {
  await app.listen({ port: config.port, host: config.host });

  // S10: resume interrupted batches after recovery/maintenance completed and the
  // HTTP server accepts requests (fire-and-forget; errors are logged internally).
  void resumeAllBatches(config.dataDir, app.getDecorator<MapService>("mapService"));
  void retryPendingSnapshots(config.dataDir).catch((err: unknown) => {
    app.log.warn({ err }, "pending Git snapshot retry failed");
  });

  if (typeof process.send === "function") {
    process.send({ type: "ready", port: config.port });
  }
  console.log(`[server-main] Listening on ${config.host}:${config.port}`);
} catch (err) {
  const errorCode = (err as NodeJS.ErrnoException).code;

  if (typeof process.send === "function") {
    process.send({
      type: "error",
      code: errorCode ?? "UNKNOWN",
      message: (err instanceof Error ? err.message : String(err)),
      port: config.port,
    });
  }
  console.error(`[server-main] Failed to listen on ${config.host}:${config.port}: ${errorCode}`);

  process.exit(1);
}

// ---------------------------------------------------------------------------
// Graceful shutdown — triggered by parent process IPC, disconnect, or a
// fatal error (uncaughtException / unhandledRejection). The `exitCode`
// distinguishes a clean shutdown (0, from IPC) from a fatal one (1, so the
// parent/supervisor knows the process died on an error and should restart it).
// ---------------------------------------------------------------------------

async function gracefulShutdown(exitCode: number = 0): Promise<void> {
  console.log(`[server-main] Shutting down (exitCode=${exitCode})...`);

  // Stop periodic cleanup
  cleanupHandle?.stop();
  cleanupHandle = null;

  try {
    await app.close();
    console.log("[server-main] Server closed");
  } catch (err) {
    console.error("[server-main] Error closing server:", err);
  }

  process.exit(exitCode);
}

// Parent process sends { type: "shutdown" } to request graceful close
process.on("message", (msg: { type: string }) => {
  if (msg.type === "shutdown") {
    gracefulShutdown(0);
  }
});

// Orphan protection: if parent process dies, IPC channel disconnects
process.on("disconnect", () => {
  console.log("[server-main] Parent process disconnected, exiting");
  gracefulShutdown(0);
});

// ---------------------------------------------------------------------------
// Resolve frontend dist directory for static file serving
// ---------------------------------------------------------------------------

/**
 * Resolve the frontend dist directory path for static file serving.
 *
 * - Packaged app with asar:true (esbuild bundle): backend.js at
 *   resources/backend/, frontend dist is unpacked to
 *   resources/app.asar.unpacked/packages/frontend/dist/ (the backend is a
 *   plain Node child process without Electron asar interception, so it can
 *   only read the unpacked copy, not the copy inside app.asar).
 * - Packaged app with asar:false: backend.js at resources/backend/,
 *   frontend at resources/app/packages/frontend/dist/
 * - Dev mode (tsx): __dirname is packages/backend/src/,
 *   frontend at packages/frontend/dist/
 * - tsc compiled: __dirname is packages/backend/dist/,
 *   frontend at packages/frontend/dist/
 *
 * Returns null if frontend dist not found (e.g. backend-only deployment).
 */
function resolveFrontendDistPath(): string | null {
  const dir = path.dirname(fileURLToPath(import.meta.url));

  const candidates = [
    // Packaged app (asar:true): resources/backend/ →
    // resources/app.asar.unpacked/packages/frontend/dist/
    path.resolve(dir, "../app.asar.unpacked/packages/frontend/dist"),
    // Packaged app (asar:false): resources/backend/ →
    // resources/app/packages/frontend/dist/
    path.resolve(dir, "../app/packages/frontend/dist"),
    // Dev/tsc: packages/backend/{src,dist}/ → packages/frontend/dist/
    path.resolve(dir, "../../frontend/dist"),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "index.html"))) {
      return candidate;
    }
  }

  return null;
}
