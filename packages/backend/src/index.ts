/**
 * Server mode entry point — starts Fastify HTTP server for standalone
 * browser / production deployment.
 *
 * This is the original `npm start` / `npm run dev` entry point.
 * The Fastify app is created by `createApp()` (shared with server-main.ts
 * used by Electron fork mode).
 */

import { config } from "./config.js";
import path from "node:path";
import { createApp } from "./app.js";
import { installFatalHandlers } from "./services/fatal-error-handler.js";
import { startConcurrencyRuntime } from "./services/concurrency/startup.js";
import { runStartupMaintenance } from "./services/knowledge-maps/startup-maintenance.js";
import { retryPendingSnapshots } from "./services/git-pending-snapshots.js";
import { resolveSharedSettingsForUser } from "./services/knowledge-maps/request-scope.js";
import { detectUserLayout } from "./services/knowledge-maps/layout-migration.js";
import { startPeriodicCleanup } from "./services/tmp-cleanup-service.js";
import { initSeedData, resolveSeedDir } from "./services/seed-service.js";
import { syncSeedToUserDir } from "./services/knowledge-seed-service.js";
import { resolveBuiltinKnowledgeDir } from "./services/builtin-knowledge-service.js";
import { ensurePlaywrightRuntime } from "./services/playwright-runtime.js";
import { resumeAllBatches } from "./agents/orchestrator/resume.js";
import type { MapService } from "./services/map-service.js";

// Playwright's registry reads PLAYWRIGHT_BROWSERS_PATH at module load time.
// Resolve the project-local browser runtime before any dynamic import("playwright").
ensurePlaywrightRuntime();

const app = await createApp({ dataDir: config.dataDir });

// Fatal errors must leave a trail: log with stack, close the server, exit
// non-zero (mirrors server-main.ts). Without this, DEV dies silently
// mid-SSE-turn with no log evidence (seen 2026-09-24, twice in one morning).
installFatalHandlers({
  onFatal: () => {
    void app
      .close()
      .catch(() => undefined)
      .finally(() => process.exit(1));
  },
});

// Concurrency runtime: acquire data-root ownership and recover journals BEFORE
// seeding, data maintenance, route access or background resumption (design §4.2).
try {
  const runtime = await startConcurrencyRuntime(config.dataDir);
  if (runtime.recovery.failed.length > 0 || runtime.recovery.isolatedMaps.length > 0) {
    app.log.warn({ recovery: runtime.recovery }, "concurrency runtime started with isolated/failed maps");
  }
} catch (err) {
  app.log.error({ err }, "concurrency runtime startup failed");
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

// 内置依赖图 seed 同步（D1）：知识图的 seed 是只读的 knowledge/，用户工作区可改。
// 启动时把 seed 同步到 data/default/dependency-graph/，并让知识服务改读该目录。
// 必须在此处做：LLM 工具读用户工作区，晚同步会导致首次查前置为空。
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
        app.log.warn(
          { files: sync.modified },
          "builtin knowledge seed 有新版本，但用户改动过，已保留用户版本（待提示合并）",
        );
      }
      process.env.BUILTIN_KNOWLEDGE_USER_DIR = knowledgeUserDir;
    } catch (err) {
      app.log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "builtin knowledge seed sync failed; falling back to seed dir",
      );
    }
  }
}

// Eager data maintenance MUST finish before serving requests (design §4.2):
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
startPeriodicCleanup(config.dataDir);

try {
  await app.listen({ port: config.port, host: config.host });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

// S10: resume interrupted batches after recovery/maintenance completed and the
// HTTP server is accepting requests (fire-and-forget; same as server-main.ts).
void resumeAllBatches(config.dataDir, app.getDecorator<MapService>("mapService"));
// Retry failed automatic Git snapshots after recovery/maintenance; each retry
// commits a real captured state and clears only covered pending entries.
void retryPendingSnapshots(config.dataDir).catch((err: unknown) => {
  app.log.warn({ err }, "pending Git snapshot retry failed");
});
