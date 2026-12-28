import type { FastifyInstance } from "fastify";
import path from "node:path";
import fse from "fs-extra";
import { localizePageAssetUrls, type RevertImpactCheckResult } from "@knowledge-world/shared";
import { formatCommitMessageForUser } from "../services/commit-message-formatter.js";
import { isValidCommitHash } from "../services/git-state-service.js";
import { isValidUserId, validateSafePath } from "../agents/path-guard.js";
import { pickPrimaryHtmlFile } from "../services/map/html-files.js";
import { logWarn } from "../services/logger.js";
import {
  invalidateNoteStateAfterRevert,
  protectNoteManuscriptsBeforeRevert,
} from "../services/notes/note-map-revert.js";
import { NoteAssetsError } from "../services/notes/note-assets.js";
import { NoteStoreError } from "../services/notes/note-store.js";
import {
  checkRevertImpacts,
  hasBlockingRevertImpact,
  RevertBlockedError,
} from "../services/knowledge-maps/revert-impact.js";
import {
  mapScopeOf,
  requestDataDir,
  requestGitService,
  requestMapService,
  scopedRoute,
} from "./request-scope.js";

export async function historyRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/git-status — check if git is installed and available
  app.get("/api/git-status", async (req) => {
    const available = await requestGitService(req).isGitAvailable();
    return { gitAvailable: available };
  });

  // GET /api/history/:userId/commits — version list with pagination
  scopedRoute(app, "get", "/api/history/:userId/commits", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const gitStateService = requestGitService(req);
    const query = req.query as { offset?: string; limit?: string };
    const offset = Math.max(0, parseInt(query.offset || "0", 10));
    const limit = Math.min(Math.max(1, parseInt(query.limit || "20", 10)), 100);

    try {
      if (!(await gitStateService.isGitAvailable())) {
        return reply.code(503).send({ error: "Git is not installed", code: "GIT_NOT_INSTALLED" });
      }
      await gitStateService.ensureRepo(userId);
      const allCommits = await gitStateService.getLog(userId, 1000);
      const page = allCommits.slice(offset, offset + limit);
      const headCommit = await gitStateService.getHeadCommit(userId);

      const commits = page.map((c) => ({
        hash: c.hash,
        fullHash: c.fullHash,
        message: c.message,
        userMessage: formatCommitMessageForUser(c.message),
        timestamp: c.timestamp,
        isCurrentHead: c.fullHash === headCommit.fullHash,
      }));

      return { commits, total: allCommits.length };
    } catch (err) {
      req.log.error({ userId, err }, "history: GET /api/history/:userId/commits failed");
      return reply.code(500).send({ error: "Failed to list commits" });
    }
  });

  // POST /api/history/:userId/revert-to — revert to a specific version
  scopedRoute(app, "post", "/api/history/:userId/revert-to", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const gitStateService = requestGitService(req);
    const mapService = requestMapService(req);
    const body = req.body as { commitHash?: string; reason?: string; force?: boolean };
    const mapScope = mapScopeOf(req);
    const noteScope = {
      userId: mapScope?.userId ?? userId,
      mapId: mapScope?.mapId ?? null,
    };

    if (!body.commitHash) {
      req.log.warn({ userId, body }, "history: POST revert-to missing commitHash");
      return reply.code(400).send({ error: "commitHash is required" });
    }
    if (!isValidCommitHash(body.commitHash)) {
      req.log.warn({ userId, commitHash: body.commitHash }, "history: revert-to invalid commit hash");
      return reply.code(400).send({ error: "invalid commitHash", code: "INVALID_REQUEST" });
    }

    const impactState: { result: RevertImpactCheckResult | null } = { result: null };
    try {
      if (!(await gitStateService.isGitAvailable())) {
        return reply.code(503).send({ error: "Git is not installed", code: "GIT_NOT_INSTALLED" });
      }
      await gitStateService.ensureRepo(userId);

      // Pass mapService so the revert acquires withWriteLock — mutually exclusive
      // with session turns and direct edits (scheme B concurrency control).
      // 影响检查放在同一把写锁内执行（beforeRevert），避免检查后、回退前被并发写入改变现状。
      const result = await gitStateService.revertToCommit(
        userId,
        body.commitHash,
        mapService,
        {
          beforeRevert: async () => {
            // Protect every note manuscript before the tree is replaced. This may
            // add a protection commit, so recompute HEAD and impacts afterwards.
            await protectNoteManuscriptsBeforeRevert({
              dataDir: requestDataDir(req),
              dirKey: userId,
              scope: noteScope,
              mapService,
              gitService: gitStateService,
            });
            const head = await gitStateService.getHeadCommit(userId);
            const changedFiles = await gitStateService.listChangedFiles(
              userId,
              body.commitHash as string,
              head.fullHash,
            );
            const checked = await checkRevertImpacts({
              dataRoot: requestDataDir(req),
              userId,
              mapId: mapScopeOf(req)?.mapId ?? null,
              targetCommit: body.commitHash as string,
              headCommit: head.fullHash,
              changedFiles,
            });
            impactState.result = checked;
            if (hasBlockingRevertImpact(checked) && body.force !== true) {
              throw new RevertBlockedError(checked.impacts);
            }
          },
          afterRevert: async () => {
            await invalidateNoteStateAfterRevert({
              dataDir: requestDataDir(req),
              dirKey: userId,
              scope: noteScope,
            });
          },
        },
      );

      // Post-revert consistency checks
      const warnings: string[] = result.warnings;

      // 1. Orphan detection
      try {
        const orphans = await mapService.detectOrphans(userId);
        if (orphans.length > 0) {
          warnings.push(`发现 ${orphans.length} 个孤立节点（父节点不存在）`);
        }
      } catch (err) {
        req.log.warn({ userId, err }, "history: post-revert orphan check failed");
      }

      // 2. html_files consistency
      try {
        const htmlWarnings = await checkHtmlFilesConsistency(requestDataDir(req), userId);
        warnings.push(...htmlWarnings);
      } catch (err) {
        req.log.warn({ userId, err }, "history: post-revert html_files check failed");
      }

      return {
        success: true,
        newCommit: {
          hash: result.newCommit.hash,
          message: result.newCommit.message,
          timestamp: result.newCommit.timestamp,
        },
        revertedCommitCount: result.revertedCommitCount,
        warnings: result.warnings,
        impacts: impactState.result?.impacts ?? [],
      };
    } catch (err) {
      if (err instanceof RevertBlockedError) {
        req.log.warn(
          { userId, commitHash: body.commitHash, impacts: err.impacts },
          "history: revert blocked by registered impact checkers",
        );
        return reply.code(409).send({
          error: "回退会影响跨图整理的结果，请先处理冲突或显式强制回退",
          code: "REVERT_BLOCKED",
          impacts: err.impacts,
        });
      }
      if (err instanceof NoteStoreError || err instanceof NoteAssetsError) {
        req.log.warn(
          { userId, commitHash: body.commitHash, code: err.kind },
          "history: note manuscript could not be protected before revert",
        );
        return reply.code(409).send({
          error: err.message,
          code: "NOTE_PROTECTION_FAILED",
        });
      }
      req.log.error({ userId, commitHash: body.commitHash, err }, "history: POST /api/history/:userId/revert-to failed");
      return reply.code(500).send({ error: "Revert failed" });
    }
  });

  // GET /api/history/:userId/preview/:commitHash — preview version data (FullMapData format)
  scopedRoute(app, "get", "/api/history/:userId/preview/:commitHash", async (req, reply) => {
    const { userId, commitHash } = req.params as { userId: string; commitHash: string };
    const gitStateService = requestGitService(req);

    try {
      if (!(await gitStateService.isGitAvailable())) {
        return reply.code(503).send({ error: "Git is not installed", code: "GIT_NOT_INSTALLED" });
      }
      await gitStateService.ensureRepo(userId);

      // Read map.json at the target commit
      const mapJson = await gitStateService.readFileAtCommit(userId, commitHash, "map.json");
      if (!mapJson) {
        return reply.code(404).send({ error: "No map.json at this commit" });
      }

      const mapData = JSON.parse(mapJson);
      const files = await gitStateService.listFilesAtCommit(userId, commitHash);

      // Read all node.json and mastery.json files
      const nodeFilePattern = /^nodes\/[^/]+\/node\.json$/;
      const nodeFiles = files.filter(
        (f) => nodeFilePattern.test(f) && !f.startsWith("nodes/_")
      );

      const nodes: Record<string, Record<string, unknown>> = {};
      for (const nf of nodeFiles) {
        const content = await gitStateService.readFileAtCommit(userId, commitHash, nf);
        if (!content) continue;

        const nodeData = JSON.parse(content);
        const nodeId = nodeData.id as string;

        // Read corresponding mastery.json
        const masteryPath = nf.replace("node.json", "mastery.json");
        const masteryContent = await gitStateService.readFileAtCommit(
          userId,
          commitHash,
          masteryPath
        );
        const mastery = masteryContent ? JSON.parse(masteryContent) : {};

        // Detect HTML files for this node.
        // ⚠️ 必须限定"恰好 3 段路径"（`nodes/{id}/{basename}.html`）：
        // 旧实现是 `startsWith(nodePrefix) && endsWith(".html")`，等价于**递归**匹配，
        // 会把 `nodes/{id}/archive/old.html` 也算成该节点的页面（且 `.split("/").pop()` 丢掉
        // `archive/` 前缀）⇒ 归档方案落地后，历史预览会显示一个"当年根本不存在的展示页"。
        // 见 plan/tmp/2026-09-19-html-archive-design.md §4.6 C-1。
        const nodePrefix = `nodes/${nodeId}/`;
        const htmlFiles = files
          .filter((f) => {
            if (!f.startsWith(nodePrefix) || !f.toLowerCase().endsWith(".html")) return false;
            const rest = f.slice(nodePrefix.length);
            return rest.length > 0 && !rest.includes("/"); // 只认顶层，排除 archive/ 等子目录
          })
          .map((f) => f.split("/").pop()!);

        nodes[nodeId] = {
          ...nodeData,
          ...mastery,
          has_html: htmlFiles.length > 0,
          // 与实时显示页用**同一条派生规则**（旧实现取 htmlFiles[0] = git ls-tree 的路径字母序，
          // 与 `pickPrimaryHtmlFile` 的"规范名优先"不一致 ⇒ 历史预览与当前显示页本来就会不同）。
          // 见同文档 §4.6 C-2。
          html_file: pickPrimaryHtmlFile(htmlFiles, nodeId) ?? undefined,
          html_files: htmlFiles,
        };
      }

      return { ...mapData, nodes };
    } catch (err) {
      req.log.error(
        { userId, commitHash, err },
        "history: GET /api/history/:userId/preview/:commitHash failed"
      );
      return reply.code(500).send({ error: "Preview failed" });
    }
  });

  // GET /api/history/:userId/file/:commitHash/* — serve a historical file at a specific commit
  scopedRoute(app, "get", "/api/history/:userId/file/:commitHash/*", async (req, reply) => {
    const { userId, commitHash } = req.params as { userId: string; commitHash: string };
    const gitStateService = requestGitService(req);
    const filePath = (req.params as Record<string, string>)["*"];

    if (!isValidUserId(userId)) {
      req.log.warn({ userId }, "history: GET file — invalid userId");
      return reply.code(400).send({ error: "Invalid userId" });
    }

    if (!filePath) {
      req.log.warn({ userId, commitHash }, "history: GET file — missing filePath");
      return reply.code(400).send({ error: "filePath is required" });
    }

    // Security: prevent path traversal and forbidden basenames
    if (filePath.includes("..")) {
      req.log.warn({ userId, commitHash, filePath }, "history: GET file — path traversal attempt");
      return reply.code(400).send({ error: "Path traversal not allowed" });
    }
    const guardResult = validateSafePath(requestDataDir(req), userId, filePath, "read");
    if (!guardResult.safe) {
      req.log.warn({ userId, commitHash, filePath, reason: guardResult.reason }, "history: GET file — path guard rejected");
      return reply.code(403).send({ error: guardResult.reason });
    }

    try {
      if (!(await gitStateService.isGitAvailable())) {
        return reply.code(503).send({ error: "Git is not installed", code: "GIT_NOT_INSTALLED" });
      }
      await gitStateService.ensureRepo(userId);
      const content = await gitStateService.readFileAtCommit(userId, commitHash, filePath);

      if (content === null) {
        req.log.warn({ userId, commitHash, filePath }, "history: GET file — not found at commit");
        return reply.code(404).send({ error: "File not found at this commit" });
      }

      // Determine content type from extension
      const ext = path.extname(filePath).toLowerCase();
      if (ext === ".html" || ext === ".htm") {
        reply.type("text/html; charset=utf-8");
      } else if (ext === ".json") {
        reply.type("application/json; charset=utf-8");
      } else if (ext === ".css") {
        reply.type("text/css; charset=utf-8");
      } else if (ext === ".js") {
        reply.type("application/javascript; charset=utf-8");
      } else {
        reply.type("application/octet-stream");
      }
      reply.header("Cache-Control", "no-cache, no-store, must-revalidate");
      return reply.send(ext === ".html" || ext === ".htm" ? localizePageAssetUrls(content) : content);
    } catch (err) {
      req.log.error({ userId, commitHash, filePath, err }, "history: GET /api/history/:userId/file/:commitHash/* failed");
      return reply.code(500).send({ error: "Failed to read historical file" });
    }
  });
}

/** Check that html_files entries in each node.json actually exist on disk */
async function checkHtmlFilesConsistency(dataDir: string, userId: string): Promise<string[]> {
  const nodesDir = path.join(dataDir, userId, "nodes");
  const warnings: string[] = [];

  let entries: string[];
  try {
    entries = await fse.readdir(nodesDir);
  } catch {
    return warnings;
  }

  for (const entry of entries) {
    if (entry.startsWith("_")) continue;
    const nodeDir = path.join(nodesDir, entry);
    const nodeJsonPath = path.join(nodeDir, "node.json");
    if (!await fse.pathExists(nodeJsonPath)) continue;

    let nodeData: Record<string, unknown>;
    try {
      nodeData = await fse.readJson(nodeJsonPath);
    } catch (err) {
      // node.json unreadable (corrupt or mid-write) — skip this node
      logWarn("history: checkHtmlFilesConsistency skipping unreadable node.json", { userId, nodeJsonPath, err: err instanceof Error ? err.message : String(err) });
      continue;
    }

    const htmlFiles = (nodeData.html_files as string[] | undefined) ?? [];
    const nodeId = (nodeData.id as string | undefined) ?? entry;
    for (const hf of htmlFiles) {
      if (!await fse.pathExists(path.join(nodeDir, hf))) {
        warnings.push(`节点 ${nodeId} 的 html_files 引用了不存在的文件: ${hf}`);
      }
    }
  }

  if (warnings.length > 0) {
    warnings.unshift(`发现 ${warnings.length} 个 html_files 引用不一致`);
  }
  return warnings;
}
