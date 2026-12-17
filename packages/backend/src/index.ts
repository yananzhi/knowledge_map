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
import { runStartupMaintenance } from "./services/knowledge-maps/startup-maintenance.js";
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

// Eager data maintenance: 业务升级 → 旧布局迁移（V0→V1）→ V1 各图升级
app.ready().then(async () => {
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

  // S10: resume 中断批次（fire-and-forget，不阻塞 app.ready——同 server-main.ts）
  void resumeAllBatches(config.dataDir, app.getDecorator<MapService>("mapService"));
});

// Periodic cleanup of _tmp/ directories (runs once on startup, then hourly)
startPeriodicCleanup(config.dataDir);

try {
  await app.listen({ port: config.port, host: config.host });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
