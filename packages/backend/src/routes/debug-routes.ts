/**
 * Debug dashboard routes — read-only runtime introspection, protected by a
 * simple token. Mounted at /api/debug/* and exempt from the cookie auth guard
 * (see app.ts) because the debug page may be opened without an app login;
 * the token guard below is the sole gate.
 *
 * All routes are GET and never mutate state. They surface:
 *   - /process       pid / platform / cwd / dataDir / build info / uptime / browser 可用性
 *   - /locks         per-user write-lock snapshot (MapService.snapshotLocks)
 *   - /turns         in-flight agent turns (TurnRegistry)
 *   - /data-version  data + manifest format versions, migration status
 *   - /llm-config    redacted effective LLM config (NEVER the full api key)
 *   - /batches/:userId  长程任务批次列表 + 精简任务树（S12a 可观测性）
 *
 * Enable by setting DEBUG_TOKEN in .env. When unset, every route returns 403
 * (closed by default — the dashboard exposes paths, pids, and trace ids).
 */

import type { FastifyInstance, FastifyPluginCallback, FastifyRequest } from "fastify";
import fse from "fs-extra";
import path from "node:path";
import { BUILD_INFO } from "../build-info.js";
import {
  BROWSER_PROBE_PENDING,
  peekBrowserAvailability,
  warmBrowserProbe,
} from "../agents/visual-review/browser-availability.js";
import { config } from "../config.js";
import {
  describePlaywrightRuntime,
  getPlaywrightRuntimeStatus,
} from "../services/playwright-runtime.js";
import { ConfigService } from "../services/config-service.js";
import { redactApiKey } from "../services/logger.js";
import { CURRENT_FORMAT_VERSION } from "../services/share-migrators.js";
import { turnRegistry as defaultTurnRegistry } from "../services/debug/turn-registry.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { ReviewLogService } from "../services/review-log-service.js";
import { readSessionStats, listSessionSummaries } from "../services/cache-stats-service.js";
import { logWarn } from "../services/logger.js";
import { isValidUserId } from "../agents/path-guard.js";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { markMapScoped, requestDataDir, scopedOr } from "./request-scope.js";

/**
 * Process start time. The backend's first import of this module happens early
 * in boot (before listen), so this is a close-enough proxy for "when the
 * backend started". Monotonic enough for an uptime display.
 */
const PROCESS_STARTED_AT = Date.now();

/** (userId, sessionId) key separator for the session-title map (same style as ActiveTurnRegistry). */
const SESSION_TITLE_SEP = "\u0000";

/**
 * Read-only session-title join for GET /turns display.
 * Reads `{dataDir}/{userId}/chat-sessions/_index.json` for userIds seen in the
 * registry. Any failure (missing dir, bad file, invalid userId) skips that user
 * with a warning and never blocks the response.
 */
async function readSessionTitles(
  dataDir: string,
  registry: { snapshot(): Array<{ userId: string; sessionId: string | null }>; recentCompletedTurns(): Array<{ userId: string; sessionId: string | null }> },
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const userIds = new Set<string>();
  for (const t of [...registry.snapshot(), ...registry.recentCompletedTurns()]) {
    if (isValidUserId(t.userId)) userIds.add(t.userId);
  }
  for (const userId of userIds) {
    try {
      const index = await fse.readJson(path.join(dataDir, userId, "chat-sessions", "_index.json"));
      const sessions = Array.isArray(index?.sessions) ? index.sessions : [];
      for (const s of sessions) {
        if (s && typeof s.id === "string" && typeof s.title === "string" && s.title.length > 0) {
          out.set(`${userId}${SESSION_TITLE_SEP}${s.id}`, s.title);
        }
      }
    } catch (err) {
      logWarn("debug-routes: session title join skipped for user", { userId, err: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

/** Token check shared by every debug route. Returns the token if configured,
 *  or null when the dashboard is disabled. */
function resolveToken(): string | null {
  // Explicit route-option token wins (lets tests inject one); fall back to env.
  const env = process.env.DEBUG_TOKEN;
  return env && env.length > 0 ? env : null;
}

/** Extract the token from either the ?token= query or the x-debug-token header. */
function extractToken(req: FastifyRequest): string | null {
  const query = (req.query ?? {}) as Record<string, unknown>;
  const fromQuery = typeof query.token === "string" ? query.token : null;
  if (fromQuery) return fromQuery;
  const fromHeader = req.headers["x-debug-token"];
  if (typeof fromHeader === "string") return fromHeader;
  return null;
}

export interface DebugRoutesOptions {
  /** Override the token (used by tests). If omitted, reads process.env.DEBUG_TOKEN. */
  token?: string;
  /** Override the dataDir (used by tests). If omitted, reads the global config.dataDir. */
  dataDir?: string;
}

/** Resolve the MapService singleton decorated onto the app by app.ts. */
function getMapService(app: FastifyInstance): {
  snapshotLocks(): Array<{ userId: string; holding: boolean; holderSessionId: string | null; acquiredAt: number | null; queueLength: number }>;
  detectedDataVersion: number;
  migrationFailed: boolean;
} {
  const decorated = (app as unknown as { mapService?: unknown }).mapService;
  if (!decorated) {
    throw new Error("debug-routes: app.mapService is not decorated — register after MapService is attached");
  }
  return decorated as {
    snapshotLocks(): Array<{ userId: string; holding: boolean; holderSessionId: string | null; acquiredAt: number | null; queueLength: number }>;
    detectedDataVersion: number;
    migrationFailed: boolean;
  };
}

// ---------------------------------------------------------------------------
// Batch summaries (S12a) — read-only views over TaskBatch for the debug page.
// ---------------------------------------------------------------------------

/** 精简任务节点：去 spec 全文 / result 全文，只留状态 + 摘要。 */
export interface DebugBatchTaskNode {
  id: string;
  parentId: string | null;
  type: string;
  status: string;
  label: string;          // = spec.description
  attempt: number;
  childIds: string[];
  reportSummary?: string; // = result.report.slice(0, 200)，仅 completed/failed 有
  startedAt?: string;
  completedAt?: string;
  handoff?: { state: string; reason?: string };
}

/** 精简批次：去 tasks 全文只留摘要数组 + 元信息（含 traceId 供 trace 链接）。 */
export interface DebugBatchSummary {
  batchId: string;
  status: string;
  userRequest: string;
  parentSessionId: string;
  traceId: string;
  rootTaskId: string;
  concurrency: number;
  taskCount: number;
  createdAt: string;
  updatedAt: string;
  tasks: DebugBatchTaskNode[];
}

/** TaskBatch → DebugBatchSummary（精简：去 spec/result 全文）。 */
function toDebugBatchSummary(batch: {
  batchId: string; status: string; userRequest: string; parentSessionId: string;
  traceId: string; rootTaskId: string; concurrency: number;
  createdAt: string; updatedAt: string;
  tasks: Record<string, {
    id: string; parentId: string | null; type: string; status: string; attempt: number;
    childIds: string[]; spec: { description: string };
    result?: { report: string };
    handoff?: { state: string; reason?: string };
    startedAt?: string; completedAt?: string;
  }>;
}): DebugBatchSummary {
  const tasks: DebugBatchTaskNode[] = Object.values(batch.tasks).map((t) => {
    const node: DebugBatchTaskNode = {
      id: t.id,
      parentId: t.parentId,
      type: t.type,
      status: t.status,
      label: t.spec.description,
      attempt: t.attempt,
      childIds: t.childIds,
    };
    if (t.result) node.reportSummary = t.result.report.slice(0, 200);
    if (t.startedAt) node.startedAt = t.startedAt;
    if (t.completedAt) node.completedAt = t.completedAt;
    if (t.type === "main-agent" && t.handoff) {
      node.handoff = { state: t.handoff.state, ...(t.handoff.reason ? { reason: t.handoff.reason } : {}) };
    }
    return node;
  });
  return {
    batchId: batch.batchId,
    status: batch.status,
    userRequest: batch.userRequest,
    parentSessionId: batch.parentSessionId,
    traceId: batch.traceId,
    rootTaskId: batch.rootTaskId,
    concurrency: batch.concurrency,
    taskCount: tasks.filter((t) => t.id !== batch.rootTaskId).length,
    createdAt: batch.createdAt,
    updatedAt: batch.updatedAt,
    tasks,
  };
}

export const debugRoutes: FastifyPluginCallback<DebugRoutesOptions> = (app, opts, done) => {
  // P2-3c：batches/reviews 接地图范围（显式地址 /api/users/u/maps/m/debug/batches…）。
  // 无 :userId 的全局端点不受影响（hook 直接返回）。
  markMapScoped(app);
  /** Reject if the dashboard is disabled or the token doesn't match. */
  function authorized(req: FastifyRequest): boolean {
    const expected = opts.token ?? resolveToken();
    if (!expected) return false; // closed by default
    return extractToken(req) === expected;
  }

  app.get("/api/debug/process", async (req, reply) => {
    if (!authorized(req)) return reply.code(403).send({ error: "debug token required" });
    const now = Date.now();
    // 浏览器可用性是截图视觉审核的前置条件（Playwright 是 devDependency，
    // 打包产物不含它）。本端点被 debug 页每 1.5s 轮询，因此**只读缓存**：
    // 未探测过就后台预热，本次返回 probing；下次轮询即可看到结果。绝不在此阻塞。
    warmBrowserProbe();
    const cached = peekBrowserAvailability();
    return {
      pid: process.pid,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      cwd: process.cwd(),
      dataDir: config.dataDir,
      startedAt: PROCESS_STARTED_AT,
      uptimeSec: Math.max(0, Math.round((now - PROCESS_STARTED_AT) / 1000)),
      build: BUILD_INFO,
      // 用 BROWSER_PROBE_PENDING 占位，而不是伪造 `reason: "probing"`——
      // 后者落在 BrowserUnavailableReason 联合之外，会让下游判别联合窄化失效，
      // 也会让只看 available 的消费者把"还没探测完"误判成"能力缺失"。
      browser: cached ?? BROWSER_PROBE_PENDING,
      // 浏览器运行时来源（bundled / override / missing / revision-mismatch…），
      // 与 browser.available 配合回答“为什么不可用、期望路径是什么”。
      browserRuntime: describePlaywrightRuntime(getPlaywrightRuntimeStatus()),
      env: {
        enableReplayApi: config.enableReplayApi,
        enableDebugCommits: config.enableDebugCommits,
        dataDirEnvSet: process.env.DATA_DIR !== undefined,
      },
    };
  });

  app.get("/api/debug/locks", async (req, reply) => {
    if (!authorized(req)) return reply.code(403).send({ error: "debug token required" });
    return { locks: getMapService(app).snapshotLocks() };
  });

  app.get("/api/debug/turns", async (req, reply) => {
    if (!authorized(req)) return reply.code(403).send({ error: "debug token required" });
    const dataDir = opts.dataDir ?? config.dataDir;
    const titles = await readSessionTitles(dataDir, defaultTurnRegistry);
    const titleOf = (userId: string, sessionId: string | null): string | null =>
      sessionId ? (titles.get(`${userId}${SESSION_TITLE_SEP}${sessionId}`) ?? null) : null;
    const turns = defaultTurnRegistry.snapshot().map((t) => ({
      ...t,
      session_title: titleOf(t.userId, t.sessionId),
      elapsedSec: Math.max(0, Math.round((Date.now() - t.startedAt) / 1000)),
      lockHoldSec: t.lockAcquiredAt === null ? null : Math.max(0, Math.round((Date.now() - t.lockAcquiredAt) / 1000)),
    }));
    const lastCompleted = defaultTurnRegistry.lastCompletedTurn();
    const lastAggregate = defaultTurnRegistry.lastCompletedTurnAggregate();
    const last = lastCompleted
      ? {
          ...lastCompleted,
          session_title: titleOf(lastCompleted.userId, lastCompleted.sessionId),
          elapsedSec: Math.max(0, Math.round((lastCompleted.finishedAt - lastCompleted.startedAt) / 1000)),
          aggregate: lastAggregate,
        }
      : null;
    const recentCompleted = defaultTurnRegistry.recentCompletedTurns().map((t) => ({
      ...t,
      session_title: titleOf(t.userId, t.sessionId),
      elapsedSec: Math.max(0, Math.round((t.finishedAt - t.startedAt) / 1000)),
    }));
    return { turns, count: turns.length, lastCompleted: last, recentCompleted };
  });

  app.get("/api/debug/data-version", async (req, reply) => {
    if (!authorized(req)) return reply.code(403).send({ error: "debug token required" });
    const ms = getMapService(app);
    return {
      currentDataVersion: CURRENT_DATA_VERSION,
      currentFormatVersion: CURRENT_FORMAT_VERSION,
      detectedDataVersion: ms.detectedDataVersion,
      migrationFailed: ms.migrationFailed,
    };
  });

  app.get("/api/debug/llm-config", async (req, reply) => {
    if (!authorized(req)) return reply.code(403).send({ error: "debug token required" });
    const query = req.query as { userId?: string };
    const userId = typeof query.userId === "string" && query.userId.length > 0 ? query.userId : "default";
    const configService = new ConfigService(config.dataDir);
    const llm = await configService.getEffectiveLLMConfig(userId);
    return {
      userId,
      protocol: llm.protocol ?? "openai",
      provider: llm.provider ?? "",
      model: llm.model ?? "",
      baseUrl: llm.base_url ?? "",
      maxTokens: llm.max_tokens ?? null,
      apiKeySet: !!llm.api_key,
      apiKeyRedacted: redactApiKey(llm.api_key ?? ""),
    };
  });

  // GET /api/debug/batches/:userId — 列出用户所有长程任务批次 + 精简任务树。
  // S12a：批次可观测性（read-only）。复用 TaskBatchService.listBatches + readBatch，
  // 任务树去 spec/result 全文只留摘要（reportSummary=result.report.slice(0,200)），
  // 避免响应过大。单批次读失败 logWarn 跳过不阻断其他批次。
  app.get("/api/debug/batches/:userId", async (req, reply) => {
    if (!authorized(req)) return reply.code(403).send({ error: "debug token required" });
    const { userId } = req.params as { userId: string };
    if (!isValidUserId(userId)) return reply.code(400).send({ error: "invalid userId" });

    const dataDir = opts.dataDir ?? config.dataDir;
    const taskService = scopedOr(req, new TaskBatchService(dataDir), (r) => new TaskBatchService(requestDataDir(r)));
    let batchIds: string[];
    try {
      batchIds = await taskService.listBatches(userId);
    } catch (err) {
      req.log.error({ userId, err }, "debug: listBatches failed");
      return reply.code(500).send({ error: "listBatches failed" });
    }

    const batches: DebugBatchSummary[] = [];
    for (const batchId of batchIds) {
      try {
        const batch = await taskService.readBatch(userId, batchId);
        batches.push(toDebugBatchSummary(batch));
      } catch (err) {
        // 单批次读失败不阻断其他批次
        logWarn("debug-routes: 跳过不可读批次", {
          userId, batchId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // 按 updatedAt 倒序（最近活跃在前）
    batches.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    return { batches };
  });

  // GET /api/debug/reviews/:userId — 新链路审核台账（P3）：聚合统计 + 最近 N 行。
  // 只读 reviews.jsonl（service 层已容错坏行/缺文件）。limit 缺席默认 50，上限 200。
  app.get("/api/debug/reviews/:userId", async (req, reply) => {
    if (!authorized(req)) return reply.code(403).send({ error: "debug token required" });
    const { userId } = req.params as { userId: string };
    if (!isValidUserId(userId)) return reply.code(400).send({ error: "invalid userId" });

    const dataDir = opts.dataDir ?? config.dataDir;
    const query = (req.query ?? {}) as Record<string, unknown>;
    const rawLimit = typeof query.limit === "string" ? Number.parseInt(query.limit, 10) : NaN;
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 50;
    const svc = scopedOr(req, new ReviewLogService(dataDir), (r) => new ReviewLogService(requestDataDir(r)));
    const [stats, recent] = await Promise.all([svc.stats(userId), svc.readRecent(userId, limit)]);
    return { stats, recent };
  });

  // ---------------------------------------------------------------------------
  // 会话缓存命中率（M7 派生层只读视图；T8 单会话 + T14 全量列表）
  // ---------------------------------------------------------------------------
  app.get("/api/debug/cache-hit", async (req, reply) => {
    if (!authorized(req)) return reply.code(403).send({ error: "debug token required" });
    const query = (req.query ?? {}) as Record<string, unknown>;
    const userId = typeof query.userId === "string" ? query.userId : "";
    if (!isValidUserId(userId)) return reply.code(400).send({ error: "invalid userId" });
    const sessionId = typeof query.sessionId === "string" && query.sessionId.length > 0
      ? query.sessionId : null;

    const dataDir = opts.dataDir ?? config.dataDir;
    try {
      if (sessionId !== null) {
        return await readSessionStats(dataDir, userId, sessionId);
      }
      // 全量列表：行带会话标题（title 列对照用）。标题是 chat 域展示字段，在此路由层
      // join——派生 service 不碰 chat 域（import 规则见 cache-stats-service.ts 头部）。
      // 读法同本文件 readSessionTitles（index 直读）；失败→全 null（fail-open，不 500）；
      // 无标题/无会话（_no-session）→ null。
      const list = await listSessionSummaries(dataDir, userId);
      let titles = new Map<string, string>();
      try {
        const index = await fse.readJson(path.join(dataDir, userId, "chat-sessions", "_index.json"));
        const sessions = Array.isArray(index?.sessions) ? index.sessions : [];
        for (const s of sessions) {
          if (s && typeof s.id === "string" && typeof s.title === "string" && s.title.length > 0) {
            titles.set(s.id, s.title);
          }
        }
      } catch (err) {
        logWarn("debug-routes: cache-hit title join skipped", {
          userId, err: err instanceof Error ? err.message : String(err),
        });
      }
      return {
        sessions: list.sessions.map((s) => ({ ...s, title: titles.get(s.session_id) ?? null })),
        unattributed_files: list.unattributed_files,
      };
    } catch (err) {
      req.log.error({ userId, sessionId, err }, "debug: cache-hit failed");
      return reply.code(500).send({ error: "cache-hit failed" });
    }
  });

  done();
};
