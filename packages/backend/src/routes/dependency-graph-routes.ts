/**
 * dependency-graph-routes.ts — 内置学习知识依赖图端点（后端 MVP + 多文件）。
 *
 * 契约：
 *   GET /api/dependency-graph/:userId → 200 {version, nodes, edges}（默认 graph.yaml）
 *   PUT /api/dependency-graph/:userId（body {version, nodes, edges}）→ 200 {ok:true, commit_hash}
 *   GET /api/dependency-graph/:userId/files → 200 {files: string[]}
 *   GET /api/dependency-graph/:userId/file?path=<rel> → 200 {version, nodes, edges}
 *   PUT /api/dependency-graph/:userId/file（body {path, version, nodes, edges}）→ 200 {ok:true, commit_hash}
 *   校验失败 → 400 {error, code}；文件不存在 → 404；非法 userId → 400 {error, code}。
 *
 * 本层只做 HTTP 适配（参数校验 / 状态码映射 / 日志），业务逻辑全在
 * DependencyGraphService。双模式：desktop 与 server 都走 HttpTransport。
 *
 * 日志红线：每个 4xx 前必 req.log.warn；每个 catch 必 req.log.error（禁空 catch）。
 */
import type { FastifyPluginCallback, FastifyReply, FastifyRequest } from "fastify";
import { config } from "../config.js";
import { isValidUserId } from "../agents/path-guard.js";
import {
  DependencyGraphError,
  DependencyGraphService,
  dependencyGraphRoots,
  type DepGraphRootId,
} from "../services/dependency-graph-service.js";
import { requestSharedSettings } from "./request-scope.js";

export interface DependencyGraphRoutesOptions {
  /** Override the dataDir (used by tests). If omitted, reads the global config.dataDir. */
  dataDir?: string;
}

/** IO 错误走 500，文件不存在走 404，其余服务层判别错走 400。 */
function statusOf(code: DependencyGraphError["code"]): number {
  if (code === "IO_ERROR") return 500;
  if (code === "NOT_FOUND") return 404;
  return 400;
}

/** 把服务层判别式错误映射为 HTTP 响应；内部错误 500。 */
function fail(
  req: FastifyRequest,
  reply: FastifyReply,
  err: unknown,
  route: string,
  ctx: Record<string, unknown>,
): FastifyReply {
  if (err instanceof DependencyGraphError) {
    const status = statusOf(err.code);
    if (status === 400) {
      req.log.warn({ ...ctx, code: err.code }, `dependency-graph: ${route} rejected`);
    } else {
      req.log.error({ ...ctx, code: err.code, err }, `dependency-graph: ${route} failed`);
    }
    return reply.code(status).send({ error: err.message, code: err.code });
  }
  req.log.error({ ...ctx, err }, `dependency-graph: ${route} failed`);
  return reply.code(500).send({ error: "Internal server error" });
}

export const dependencyGraphRoutes: FastifyPluginCallback<DependencyGraphRoutesOptions> = (
  app,
  opts,
  done,
) => {
  const dataDir = opts.dataDir ?? config.dataDir;
  const service = new DependencyGraphService(dataDir);
  const sharedServices = new Map<string, DependencyGraphService>();

  /**
   * 依赖树属于「数据空间共享设置」：V1 读 `<space>/settings/dependency-graph`，
   * 旧布局读 `<root>/<userId>/dependency-graph`。测试可用 opts.dataDir 固定。
   */
  async function serviceOf(
    req: FastifyRequest,
  ): Promise<{ service: DependencyGraphService; key: string; dataDir: string }> {
    const userId = (req.params as { userId: string }).userId;
    if (opts.dataDir) return { service, key: userId, dataDir: opts.dataDir };
    const target = await requestSharedSettings(req);
    let svc = sharedServices.get(target.dataDir);
    if (!svc) {
      svc = new DependencyGraphService(target.dataDir);
      sharedServices.set(target.dataDir, svc);
    }
    return { service: svc, key: target.dirKey, dataDir: target.dataDir };
  }

  app.get<{ Params: { userId: string } }>(
    "/api/dependency-graph/:userId",
    async (req: FastifyRequest<{ Params: { userId: string } }>, reply: FastifyReply) => {
      const { userId } = req.params;
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, "dependency-graph: GET /api/dependency-graph/:userId — invalid userId");
        return reply.code(400).send({ error: "Invalid userId", code: "INVALID_USER_ID" });
      }
      try {
        const { service: svc, key } = await serviceOf(req);
        return await svc.getGraph(key);
      } catch (err) {
        return fail(req, reply, err, "GET /api/dependency-graph/:userId", { userId });
      }
    },
  );

  app.put<{ Params: { userId: string }; Body: unknown }>(
    "/api/dependency-graph/:userId",
    async (req: FastifyRequest<{ Params: { userId: string }; Body: unknown }>, reply: FastifyReply) => {
      const { userId } = req.params;
      const route = "PUT /api/dependency-graph/:userId";
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, `dependency-graph: ${route} — invalid userId`);
        return reply.code(400).send({ error: "Invalid userId", code: "INVALID_USER_ID" });
      }
      try {
        const { service: svc, key } = await serviceOf(req);
        const { commit_hash } = await svc.saveGraph(key, req.body ?? {});
        return { ok: true, commit_hash };
      } catch (err) {
        return fail(req, reply, err, route, { userId });
      }
    },
  );

  // 文件列表（相对路径排序，含子目录；目录不存在视为空）
  app.get<{ Params: { userId: string } }>(
    "/api/dependency-graph/:userId/files",
    async (req: FastifyRequest<{ Params: { userId: string } }>, reply: FastifyReply) => {
      const { userId } = req.params;
      const route = "GET /api/dependency-graph/:userId/files";
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, `dependency-graph: ${route} — invalid userId`);
        return reply.code(400).send({ error: "Invalid userId", code: "INVALID_USER_ID" });
      }
      try {
        const { service: svc, key } = await serviceOf(req);
        return { files: await svc.listGraphFiles(key) };
      } catch (err) {
        return fail(req, reply, err, route, { userId });
      }
    },
  );

  // 跨文件节点索引（方案 B：编辑器解析"被引用的外部节点"，如物理引用数学）
  app.get<{ Params: { userId: string } }>(
    "/api/dependency-graph/:userId/node-index",
    async (req: FastifyRequest<{ Params: { userId: string } }>, reply: FastifyReply) => {
      const { userId } = req.params;
      const route = "GET /api/dependency-graph/:userId/node-index";
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, `dependency-graph: ${route} — invalid userId`);
        return reply.code(400).send({ error: "Invalid userId", code: "INVALID_USER_ID" });
      }
      try {
        const { service: svc, key } = await serviceOf(req);
        return { nodes: await svc.getNodeIndex(key) };
      } catch (err) {
        return fail(req, reply, err, route, { userId });
      }
    },
  );

  // 可浏览的根目录白名单（「打开」面板用）
  app.get<{ Params: { userId: string } }>(
    "/api/dependency-graph/:userId/roots",
    async (req: FastifyRequest<{ Params: { userId: string } }>, reply: FastifyReply) => {
      const { userId } = req.params;
      const route = "GET /api/dependency-graph/:userId/roots";
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, `dependency-graph: ${route} — invalid userId`);
        return reply.code(400).send({ error: "Invalid userId", code: "INVALID_USER_ID" });
      }
      try {
        const { key, dataDir: targetDir } = await serviceOf(req);
        return { roots: dependencyGraphRoots(targetDir, key) };
      } catch (err) {
        return fail(req, reply, err, route, { userId });
      }
    },
  );

  // 目录浏览：?root=data|project&dir=<相对目录> → {dirs, files, dir, root}
  app.get<{ Params: { userId: string }; Querystring: { root?: string; dir?: string } }>(
    "/api/dependency-graph/:userId/browse",
    async (
      req: FastifyRequest<{ Params: { userId: string }; Querystring: { root?: string; dir?: string } }>,
      reply: FastifyReply,
    ) => {
      const { userId } = req.params;
      const route = "GET /api/dependency-graph/:userId/browse";
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, `dependency-graph: ${route} — invalid userId`);
        return reply.code(400).send({ error: "Invalid userId", code: "INVALID_USER_ID" });
      }
      try {
        const { service: svc, key } = await serviceOf(req);
        return await svc.browseRoot(key, req.query.root ?? "data", req.query.dir ?? "");
      } catch (err) {
        return fail(req, reply, err, route, { userId, root: req.query.root, dir: req.query.dir });
      }
    },
  );

  // 读指定文件（缺席 404，不回退 seed）；?root= 可选，默认 data
  app.get<{ Params: { userId: string }; Querystring: { path?: unknown; root?: string } }>(
    "/api/dependency-graph/:userId/file",
    async (
      req: FastifyRequest<{ Params: { userId: string }; Querystring: { path?: unknown; root?: string } }>,
      reply: FastifyReply,
    ) => {
      const { userId } = req.params;
      const route = "GET /api/dependency-graph/:userId/file";
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, `dependency-graph: ${route} — invalid userId`);
        return reply.code(400).send({ error: "Invalid userId", code: "INVALID_USER_ID" });
      }
      try {
        const { service: svc, key } = await serviceOf(req);
        return await svc.getGraphFile(key, req.query.path, parseRoot(req.query.root));
      } catch (err) {
        return fail(req, reply, err, route, { userId, path: req.query.path });
      }
    },
  );

  // 写指定文件（body {path, root?, version, nodes, edges}；自动建父目录 + 快照）
  app.put<{ Params: { userId: string }; Body: { path?: unknown; root?: unknown } & Record<string, unknown> }>(
    "/api/dependency-graph/:userId/file",
    async (
      req: FastifyRequest<{ Params: { userId: string }; Body: { path?: unknown; root?: unknown } & Record<string, unknown> }>,
      reply: FastifyReply,
    ) => {
      const { userId } = req.params;
      const route = "PUT /api/dependency-graph/:userId/file";
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, `dependency-graph: ${route} — invalid userId`);
        return reply.code(400).send({ error: "Invalid userId", code: "INVALID_USER_ID" });
      }
      const body = req.body ?? {};
      try {
        const { service: svc, key } = await serviceOf(req);
        const { commit_hash } = await svc.saveGraphFile(
          key,
          body.path,
          body,
          parseRoot(body.root),
        );
        return { ok: true, commit_hash };
      } catch (err) {
        return fail(req, reply, err, route, { userId, path: body.path });
      }
    },
  );

  // 上传一个做好的依赖文件（UI「上传」）：平铺到 dependency-graph 目录，
  // 重名时静默加学科前缀改名（不覆盖）。
  app.post<{ Params: { userId: string }; Body: { filename?: unknown; content?: unknown } }>(
    "/api/dependency-graph/:userId/upload",
    { bodyLimit: 20 * 1024 * 1024 },
    async (
      req: FastifyRequest<{ Params: { userId: string }; Body: { filename?: unknown; content?: unknown } }>,
      reply: FastifyReply,
    ) => {
      const { userId } = req.params;
      const route = "POST /api/dependency-graph/:userId/upload";
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, `dependency-graph: ${route} — invalid userId`);
        return reply.code(400).send({ error: "Invalid userId", code: "INVALID_USER_ID" });
      }
      const body = req.body ?? {};
      try {
        const { service: svc, key } = await serviceOf(req);
        const { path: savedPath, commit_hash } = await svc.importGraphFile(
          key,
          body.filename,
          body.content,
        );
        return { ok: true, path: savedPath, commit_hash };
      } catch (err) {
        return fail(req, reply, err, route, { userId, filename: body.filename });
      }
    },
  );

  done();
};

/** `?root=` 白名单解析（缺省 data；非法值 → INVALID_PATH 以走统一错误映射）。 */
function parseRoot(raw: unknown): DepGraphRootId {
  if (raw === undefined || raw === "" || raw === "data") return "data";
  if (raw === "project") return "project";
  throw new DependencyGraphError("INVALID_PATH", `未知的根目录: "${String(raw)}"`);
}
