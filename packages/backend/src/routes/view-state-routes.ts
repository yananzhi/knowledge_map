import type { FastifyPluginCallback, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { isValidUserId } from "../agents/path-guard.js";
import { ViewStatePutBodySchema } from "@knowledge-world/shared";
import { ViewStateService } from "../services/view-state-service.js";
import { ChatService } from "../services/chat-service.js";
import { MapService } from "../services/map-service.js";
import { markMapScoped, requestDataDir, requestMapService } from "./request-scope.js";

export interface ViewStateRoutesOptions {
  dataDir?: string;
}

/**
 * 跨端视图状态同步端点（设计见 plan/tmp/2026-09-23-view-state-sync-design.md §5）。
 *
 * GET /api/view-state/:userId → { viewState }
 * PUT /api/view-state/:userId → { viewState }（按 scope merge，服务端打时间戳）
 *
 * - 鉴权：零代码——挂 /api/* 下，继承 app.ts 全局 cookie guard。
 * - 高频 UI 状态：不接 git auto-commit。
 * - 双模式：HTTP 路由，desktop 与 server 都走 HttpTransport，天然双模式可用。
 */
export const viewStateRoutes: FastifyPluginCallback<ViewStateRoutesOptions> = (
  app, opts, done,
) => {
  // 视图状态属于「地图内」：V1 落在 maps/<mapId>/view-state.json，各图独立恢复
  // （设计讨论稿 §视图状态）。测试可传 dataDir 固定目录，绕过请求范围。
  if (!opts.dataDir) markMapScoped(app);
  const dataDirOf = (req: FastifyRequest): string => opts.dataDir ?? requestDataDir(req);
  const mapServiceOf = (req: FastifyRequest) =>
    opts.dataDir ? new MapService(opts.dataDir) : requestMapService(req);

  /** 人话日志：ID 解析成标题/label（会话标题、节点名），解析失败回退 ID 本身。 */
  async function describeSnapshot(
    req: FastifyRequest,
    userId: string,
    activeSessionId: string | undefined,
    sessionView: { sessionId: string; selectedNodeId: string | null } | undefined,
  ): Promise<{ activeTitle: string; viewTitle: string; nodeLabel: string }> {
    const dataDir = dataDirOf(req);
    const chatService = new ChatService(dataDir);
    const mapService = mapServiceOf(req);
    let activeTitle = activeSessionId ?? "-";
    let viewTitle = sessionView?.sessionId ?? "-";
    let nodeLabel = sessionView?.selectedNodeId ?? "-";
    try {
      const index = await chatService.readIndex(userId);
      const byId = new Map(index.sessions.map((s) => [s.id, s.title ?? s.id]));
      if (activeSessionId && byId.has(activeSessionId)) activeTitle = byId.get(activeSessionId)!;
      if (sessionView && byId.has(sessionView.sessionId)) viewTitle = byId.get(sessionView.sessionId)!;
    } catch { /* 回退 ID */ }
    try {
      if (sessionView?.selectedNodeId) {
        const node = await mapService.readNode(userId, sessionView.selectedNodeId);
        if (node.label) nodeLabel = node.label;
      }
    } catch { /* 回退 ID */ }
    return { activeTitle, viewTitle, nodeLabel };
  }

  app.get<{ Params: { userId: string } }>(
    "/api/view-state/:userId",
    async (req, reply) => {
      const { userId } = req.params;
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, "view-state: GET /api/view-state/:userId — invalid userId");
        return reply.code(400).send({ error: "Invalid userId" });
      }
      try {
        const viewState = await new ViewStateService(dataDirOf(req)).readViewState(userId);
        return { viewState };
      } catch (err) {
        req.log.error({ userId, err }, "view-state: GET /api/view-state/:userId failed");
        return reply.code(500).send({ error: "Failed to read view state" });
      }
    },
  );

  app.put<{ Params: { userId: string }; Body: unknown }>(
    "/api/view-state/:userId",
    async (req, reply) => {
      const { userId } = req.params;
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, "view-state: PUT /api/view-state/:userId — invalid userId");
        return reply.code(400).send({ error: "Invalid userId" });
      }
      let parsed: ReturnType<typeof ViewStatePutBodySchema.parse>;
      try {
        parsed = ViewStatePutBodySchema.parse(req.body ?? {});
      } catch (err) {
        if (err instanceof ZodError) {
          req.log.warn({ userId, issues: err.issues }, "view-state: PUT validation failed");
        } else {
          req.log.warn({ userId, err }, "view-state: PUT validation failed");
        }
        return reply.code(400).send({ error: "Invalid view-state body" });
      }
      try {
        const viewState = await new ViewStateService(dataDirOf(req)).putViewState(userId, parsed);
        const names = await describeSnapshot(req, userId, viewState.activeSessionId, parsed.sessionView ?? undefined);
        req.log.info(
          {
            userId,
            clientId: parsed.clientId,
            scopes: {
              global: parsed.collapsedNodeIds !== undefined || parsed.activeSessionId !== undefined,
              session: parsed.sessionView?.sessionId,
            },
            activeSessionId: viewState.activeSessionId,
          },
          `[view-state] 浏览器${parsed.clientId ?? "?"} | 当前会话:${names.activeTitle} | 存档视图:${names.viewTitle} | 选点:${names.nodeLabel}`,
        );
        return { viewState };
      } catch (err) {
        req.log.error({ userId, err }, "view-state: PUT /api/view-state/:userId failed");
        return reply.code(500).send({ error: "Failed to write view state" });
      }
    },
  );

  done();
};
