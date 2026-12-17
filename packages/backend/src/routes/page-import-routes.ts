import type { FastifyInstance } from "fastify";
import { isValidNodeId, isValidUserId } from "../agents/path-guard.js";
import { markMapScoped, requestGitService, requestMapService } from "./request-scope.js";

/**
 * 手动导入单文件 HTML 页面到指定节点（儿童游戏 HTML 导入场景）。
 *
 * 与 agent 的 edit_html 工具写页面共用 MapService.addHtmlFile；区别在于本路由
 * 面向人工上传，服务端强制「仅限空节点」（html_files 必须为空），避免误覆盖
 * agent 生成的学习页。文件名统一派生为 {nodeId}.html——与 findPrimaryHtmlFile
 * 的主页面约定一致，并规避原始文件名的 URL 编码/路径问题。
 */

/** 单文件上限 20MB（用户决策）；路由 bodyLimit 留出 JSON 转义余量 */
const MAX_IMPORT_BYTES = 20 * 1024 * 1024;

export async function pageImportRoutes(app: FastifyInstance): Promise<void> {
  markMapScoped(app);

  app.post(
    "/api/map/:userId/nodes/:nodeId/import-html",
    { bodyLimit: Math.floor(MAX_IMPORT_BYTES * 1.5) },
    async (req, reply) => {
      const { userId, nodeId } = req.params as { userId: string; nodeId: string };
      const mapService = requestMapService(req);
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, "page-import: invalid userId");
        return reply.code(400).send({ error: "Invalid userId" });
      }
      if (!isValidNodeId(nodeId)) {
        req.log.warn({ userId, nodeId }, "page-import: invalid nodeId");
        return reply.code(400).send({ error: "Invalid nodeId" });
      }

      const body = (req.body ?? {}) as { content?: unknown };
      const content = body.content;
      if (typeof content !== "string" || content.trim().length === 0) {
        req.log.warn({ userId, nodeId }, "page-import: missing or empty content");
        return reply.code(400).send({ error: "content is required" });
      }
      if (Buffer.byteLength(content, "utf-8") > MAX_IMPORT_BYTES) {
        req.log.warn({ userId, nodeId, bytes: Buffer.byteLength(content, "utf-8") }, "page-import: content too large");
        return reply.code(400).send({ error: "content too large (max 20MB)" });
      }
      if (!/<html[\s>]/i.test(content) && !/<body[\s>]/i.test(content)) {
        req.log.warn({ userId, nodeId }, "page-import: content does not look like an html document");
        return reply.code(400).send({ error: "content is not an html document" });
      }

      let node;
      try {
        node = await mapService.readNode(userId, nodeId);
      } catch (err) {
        req.log.error({ userId, nodeId, err }, "page-import: failed to read node");
        return reply.code(404).send({ error: "Node not found" });
      }
      if (node.node_type === "page:note") {
        req.log.warn({ userId, nodeId }, "page-import: refusing note node");
        return reply.code(400).send({ error: "Cannot import HTML into a Markdown note node" });
      }
      if (node.node_type === "page:wrongbook") {
        req.log.warn({ userId, nodeId }, "page-import: refusing wrongbook node");
        return reply.code(400).send({ error: "Cannot import into a wrongbook node" });
      }
      if (node.html_files.length > 0) {
        req.log.warn({ userId, nodeId, html_files: node.html_files }, "page-import: node already has pages");
        return reply.code(409).send({ error: "Node already has html page(s); import is limited to empty nodes" });
      }

      const fileName = `${nodeId}.html`;
      let commitHash: string | null = null;
      try {
        const gitStateService = requestGitService(req);
        // 先确保 repo 已初始化（避免导入文件被 initial commit 吞掉，导致无独立 import 提交）
        await gitStateService.ensureRepo(userId);
        await mapService.addHtmlFile(userId, nodeId, fileName, content);
        mapService.bumpRevision(userId);
        // 版本管理：创建 git 快照，供历史/回滚使用（与 move/clone 等直接编辑一致）
        try {
          const commitInfo = await gitStateService.autoCommitIfAvailable(userId, `import-html: ${nodeId}`);
          commitHash = commitInfo?.hash ?? null;
        } catch (gitErr) {
          req.log.warn({ userId, nodeId, err: gitErr instanceof Error ? gitErr.message : String(gitErr) }, "page-import: git commit failed (non-fatal)");
        }
      } catch (err) {
        req.log.error({ userId, nodeId, err }, "page-import: failed to write html file");
        return reply.code(500).send({ error: "Failed to write html file" });
      }
      req.log.info({ userId, nodeId, fileName, bytes: Buffer.byteLength(content, "utf-8") }, "page-import: imported");
      return reply.code(200).send({ ok: true, html_file: fileName, commit_hash: commitHash });
    },
  );
}
