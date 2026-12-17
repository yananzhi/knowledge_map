/**
 * selfcheck-routes.ts — 自检 L3 双入口之 Debug 入口。
 *
 * 与 debug-routes.ts（全 GET 只读）区分：本路由会**新建聊天 Session 并写入报告**
 * （写操作），语义上不属于只读 debug 路由，故独立成文件（同 batch-control-routes
 * 前例）。复用相同的访问控制：
 *   - 前缀 /api/debug/selfcheck/* 命中 app.ts 的 /api/debug/ cookie 豁免
 *   - 同一 DEBUG_TOKEN guard（?token= 或 x-debug-token 头）
 *
 * 端点：
 *   POST /api/debug/selfcheck/:userId — 运行第一层自检（L0→L1→L2），把 markdown
 *     报告投进一个新聊天 Session，并把该会话置为 active（chat 索引 + view-state
 *     全局会话指针，两半都写），返回 {sessionId, summary}。前端用
 *     `/?session=<id>` 交接打开该会话（见 frontend services/session-hint.ts）。
 *   POST /api/debug/selfcheck/:userId/repair — 人工修复入口（Debug 页「认领 / 归档」按钮）。
 *     与聊天里的 LLM 工具共用 `services/selfcheck/repair-actions.ts`（快照 + 复检 + 拒绝理由），
 *     返回 {ok, display, updatedNodes, data}。
 */

import type { FastifyPluginCallback, FastifyRequest, FastifyReply } from "fastify";
import { config } from "../config.js";
import { ChatService } from "../services/chat-service.js";
import { ViewStateService } from "../services/view-state-service.js";
import { isValidUserId } from "../agents/path-guard.js";
import {
  buildReport,
  listProbes,
  registerDefaultSelfchecks,
  renderMarkdownReport,
} from "../services/selfcheck/index.js";
import { runProbes } from "../services/selfcheck/runner.js";
import { runRepairAction } from "../services/selfcheck/repair-actions.js";
import { markMapScoped, requestDataDir, scopedOr } from "./request-scope.js";

/** token 解析（与 debug-routes / batch-control 同模式，独立重复以避免改现有测试）。 */
function resolveToken(): string | null {
  const env = process.env.DEBUG_TOKEN;
  return env && env.length > 0 ? env : null;
}
function extractToken(req: FastifyRequest): string | null {
  const query = (req.query ?? {}) as Record<string, unknown>;
  const fromQuery = typeof query.token === "string" ? query.token : null;
  if (fromQuery) return fromQuery;
  const fromHeader = req.headers["x-debug-token"];
  if (typeof fromHeader === "string") return fromHeader;
  return null;
}

export interface SelfcheckRoutesOptions {
  /** Override the token (used by tests). If omitted, reads process.env.DEBUG_TOKEN. */
  token?: string;
  /** Override the dataDir (used by tests). If omitted, reads the global config.dataDir. */
  dataDir?: string;
}

export const selfcheckRoutes: FastifyPluginCallback<SelfcheckRoutesOptions> = (app, opts, done) => {
  if (!opts.dataDir) markMapScoped(app);

  function authorized(req: FastifyRequest): boolean {
    const expected = opts.token ?? resolveToken();
    if (!expected) return false; // closed by default
    return extractToken(req) === expected;
  }

  function forbid(reply: FastifyReply): void {
    void reply.code(403).send({ error: "debug token required" });
  }

  // POST /api/debug/selfcheck/:userId — 运行自检并投进新 Session。
  app.post("/api/debug/selfcheck/:userId", async (req, reply) => {
    if (!authorized(req)) return forbid(reply);
    const { userId } = req.params as { userId: string };
    if (!isValidUserId(userId)) return reply.code(400).send({ error: "invalid userId" });
    const body = (req.body ?? {}) as { checkIds?: unknown; category?: unknown };
    const checkIds = Array.isArray(body.checkIds)
      ? body.checkIds.filter((c): c is string => typeof c === "string")
      : null;
    const category = typeof body.category === "string" && body.category.length > 0 ? body.category : null;

    const dataDir = scopedOr(req, opts.dataDir ?? config.dataDir, requestDataDir);
    try {
      registerDefaultSelfchecks();
      let probes = listProbes();
      if (checkIds) probes = probes.filter((p) => checkIds.includes(p.id));
      if (category) probes = probes.filter((p) => p.category === category);
      if (probes.length === 0) return reply.code(400).send({ error: "no matching probes" });

      const result = await runProbes(probes, { dataDir, userId });
      const report = buildReport(result.findings, { dataDir, userId });
      const markdown = renderMarkdownReport(report);

      const chatService = new ChatService(dataDir);
      const session = await chatService.createSession(userId, {
        title: `自检报告 ${new Date().toLocaleString("zh-CN", { hour12: false })}`,
      });
      await chatService.appendMessage(userId, session.id, {
        role: "assistant",
        content: markdown,
        ts: new Date().toISOString(),
      });
      // 会话切换的另一半：view-state 的全局会话指针（_index.json 的镜像）。
      // 只写索引不写镜像 ⇒ 前端挂载时「远端真理优先」（用户决策 2026-09-23）
      // 会按过期镜像把界面切回旧会话，报告等于没投进去。
      await new ViewStateService(dataDir).putViewState(userId, { activeSessionId: session.id });
      // 顺带把报告本体返回给 Debug 页：页面要按 finding 的 fix.toolHint 渲染「认领 / 归档」按钮
      // （只给摘要的话前端只能去解析 markdown）。
      return { sessionId: session.id, summary: report.summary, probeErrors: result.probeErrors, report };
    } catch (err) {
      req.log.error({ userId, err }, "selfcheck: run failed");
      return reply.code(500).send({ error: "selfcheck failed" });
    }
  });

  // POST /api/debug/selfcheck/:userId/repair — 人工修复入口（Debug 自检页的「认领 / 归档」按钮）。
  //
  // 与聊天里的 LLM 工具共用 `services/selfcheck/repair-actions.ts` 的执行语义：同一个动作只有一份
  // 实现（前置校验 → Git 快照 → 修 → 重跑探针复检），否则"人工点的修复"和"LLM 调的修复"会分叉。
  // 拒绝（非孤儿 / 展示页 / 文件名非法）走 400 + 可读理由，不做成 500：那是预期路径。
  app.post("/api/debug/selfcheck/:userId/repair", async (req, reply) => {
    if (!authorized(req)) return forbid(reply);
    const { userId } = req.params as { userId: string };
    if (!isValidUserId(userId)) {
      req.log.warn({ userId }, "selfcheck: repair 参数校验失败：invalid userId");
      return reply.code(400).send({ error: "invalid userId" });
    }
    const body = (req.body ?? {}) as {
      action?: unknown;
      nodeId?: unknown;
      filenames?: unknown;
      setPrimary?: unknown;
    };
    const action = body.action === "adopt" || body.action === "archive" ? body.action : null;
    const nodeId = typeof body.nodeId === "string" && body.nodeId.length > 0 ? body.nodeId : null;
    const filenames = Array.isArray(body.filenames)
      ? body.filenames.filter((f): f is string => typeof f === "string" && f.length > 0)
      : [];
    if (!action || !nodeId || filenames.length === 0) {
      req.log.warn(
        { userId, action: body.action, nodeId: body.nodeId, filenames: body.filenames },
        "selfcheck: repair 参数校验失败：action/nodeId/filenames 不完整",
      );
      return reply.code(400).send({ error: "action(adopt|archive) + nodeId + filenames[] 必填" });
    }
    const setPrimary = typeof body.setPrimary === "boolean" ? body.setPrimary : undefined;
    const dataDir = scopedOr(req, opts.dataDir ?? config.dataDir, requestDataDir);
    try {
      const outcome = await runRepairAction({ dataDir, userId, action, nodeId, filenames, setPrimary });
      if (!outcome.ok) {
        req.log.warn(
          { userId, nodeId, action, filenames, reason: outcome.display },
          "selfcheck: repair 被拒绝（未动盘）",
        );
        return reply.code(400).send({ error: outcome.display });
      }
      return { ok: true, display: outcome.display, updatedNodes: outcome.updatedNodes, data: outcome.data };
    } catch (err) {
      req.log.error({ userId, nodeId, action, filenames, err }, "selfcheck: repair failed");
      return reply.code(500).send({ error: "repair failed" });
    }
  });

  done();
};
