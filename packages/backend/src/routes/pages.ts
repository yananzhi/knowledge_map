import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import fse from "fs-extra";
import path from "node:path";
import { isStoredNodeId, localizePageAssetUrls } from "@knowledge-world/shared";
import { validateSafePath, isValidUserId } from "../agents/path-guard.js";
import { PAGE_BASENAME_REGEX } from "../services/map/page-filename.js";
import { requestDataDir, requestMapService, scopedRoute } from "./request-scope.js";

// 顶层页面与 viz/ 子目录页面的 basename 规则相同（子目录由路由决定）。
// 规则本体在 `services/map/page-filename.ts`（写侧"认领孤儿页"必须与这里同源，
// 否则认领进来的页面会 400），此处只是别名，禁止再抄一份正则。
const VIZ_FILE_NAME_REGEX = PAGE_BASENAME_REGEX;
const ROOT_FILE_NAME_REGEX = PAGE_BASENAME_REGEX;
/** Batch version request file entry: node dir + path relative to it (allows viz/...). */
const BATCH_FILE_REGEX = /^(?:viz\/)?[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/;
/** Max files per batch version request (single central poller stays far below this). */
export const PAGE_VERSIONS_BATCH_CAP = 100;

/**
 * 归档子目录名：`nodes/{id}/archive/`。
 *
 * 归档方案（plan/tmp/2026-09-19-html-archive-design.md）：旧页面移进这里 ⇒ 退出"展示页派生规则"
 * （`findHtmlFiles` 只扫顶层），但**老 URL 仍可访问**（本文件的 fallback 保证）。
 * URL 形状完全不变：`/api/pages/{userId}/{nodeId}/{fileName}`。
 */
const ARCHIVE_SUBDIR = "archive";

/** validateSafePath + 存在性检查；返回可读的绝对路径，或 null（不抛）。 */
async function resolveReadablePage(
  dataDir: string,
  userId: string,
  relativePath: string,
): Promise<string | null> {
  const guardResult = validateSafePath(dataDir, userId, relativePath, "read");
  if (!guardResult.safe) return null;
  const fullPath = path.join(dataDir, userId, relativePath);
  return (await fse.pathExists(fullPath)) ? fullPath : null;
}

async function servePage(
  req: FastifyRequest,
  reply: FastifyReply,
  dataDir: string,
  userId: string,
  nodeId: string,
  fileName: string,
  subDir: string | null,
) {
  if (!isValidUserId(userId)) {
    return reply.code(400).send({ error: "Invalid userId" });
  }
  if (!isStoredNodeId(nodeId)) {
    return reply.code(400).send({ error: "Invalid nodeId" });
  }

  const nameRegex = subDir ? VIZ_FILE_NAME_REGEX : ROOT_FILE_NAME_REGEX;
  if (!nameRegex.test(fileName)) {
    return reply.code(400).send({ error: "Invalid fileName format" });
  }

  const relativePath = subDir
    ? path.join("nodes", nodeId, subDir, fileName)
    : path.join("nodes", nodeId, fileName);

  type PageReadResult = {
    filePath: string;
    servedFromArchive: boolean;
    content: string;
  } | null;

  let resolved: PageReadResult;
  try {
    resolved = await requestMapService(req).withStableRead<PageReadResult>(userId, async () => {
      let filePath = await resolveReadablePage(dataDir, userId, relativePath);
      let servedFromArchive = false;

      // V15 软链接代理：link 目录本身无页面，URL 形状不变，就地换到 target 同名文件。
      // （读 node.json 判定 link_target；目标缺失/非法则自然落到 404。）
      if (!filePath && !subDir) {
        try {
          const raw = (await fse.readJson(
            path.join(dataDir, userId, "nodes", nodeId, "node.json"),
          )) as { link_target?: unknown };
          if (typeof raw?.link_target === "string" && isStoredNodeId(raw.link_target)) {
            const peer = await resolveReadablePage(dataDir, userId, path.join("nodes", raw.link_target, fileName));
            if (peer) {
              req.log.info({ userId, nodeId, link_target: raw.link_target, fileName }, "pages: served via link_target proxy");
              filePath = peer;
            }
          }
        } catch {
          // node.json 不可读 ⇒ 按普通缺失处理（下方 404）
        }
      }

      // 顶层找不到 ⇒ 去 archive/ 兜底（仅 root 页面；viz/ 是 legacy 路由，语义不动）。
      // 注意：文件名正则仍只校验 basename ⇒ 归档**不会**让非法名字变得可访问。
      if (!filePath && !subDir) {
        filePath = await resolveReadablePage(dataDir, userId, path.join("nodes", nodeId, ARCHIVE_SUBDIR, fileName));
        servedFromArchive = filePath !== null;
      }

      if (!filePath) return null;
      const content = await fse.readFile(filePath, "utf-8");
      return { filePath, servedFromArchive, content };
    });
  } catch (err) {
    req.log.error({ userId, nodeId, fileName, subDir, err }, "pages: failed to read page file");
    return reply.code(500).send({ error: "Failed to read page" });
  }

  if (!resolved) {
    req.log.warn({ userId, nodeId, fileName, subDir }, "pages: file not found");
    return reply.code(404).send({ error: "Page not found" });
  }
  if (resolved.servedFromArchive) {
    // 老链接命中归档页：留痕便于排查"这个页面为什么还在"
    req.log.info({ userId, nodeId, fileName }, "pages: served archived page (top-level miss)");
  }
  reply.type("text/html; charset=utf-8");
  reply.header("Cache-Control", "no-cache, no-store, must-revalidate");
  return reply.send(localizePageAssetUrls(resolved.content));
}

export async function pageRoutes(app: FastifyInstance): Promise<void> {
  // Legacy route: serves viz/ subdirectory HTML files for multi-step mode nodes.
  // Single-file mode nodes do not create viz/ directories, so this route is only
  // used by older nodes generated under the multi-step architecture.
  scopedRoute(app, "get", "/api/pages/:userId/:nodeId/viz/:fileName", async (req, reply) => {
    const { userId, nodeId, fileName } = req.params as {
      userId: string;
      nodeId: string;
      fileName: string;
    };
    return servePage(req, reply, requestDataDir(req), userId, nodeId, fileName, "viz");
  });

  scopedRoute(app, "get", "/api/pages/:userId/:nodeId/:fileName", async (req, reply) => {
    const { userId, nodeId, fileName } = req.params as {
      userId: string;
      nodeId: string;
      fileName: string;
    };
    return servePage(req, reply, requestDataDir(req), userId, nodeId, fileName, null);
  });

  // Batch file-version endpoint for the frontend central page poller (Scheme C).
  // One tick sends one request with all open pages; each entry resolves to
  // "mtimeMs-size" or null (missing/illegal → treated as changed by the caller).
  // Per-entry failures never fail the batch; only malformed envelopes do (400).
  scopedRoute(app, "post", "/api/pages/:userId/versions", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const dataDir = requestDataDir(req);
    if (!isValidUserId(userId)) {
      req.log.warn({ userId }, "pages: POST /api/pages/:userId/versions validation failed: invalid userId");
      return reply.code(400).send({ error: "Invalid userId" });
    }
    const body = req.body as { files?: unknown };
    if (!body || !Array.isArray(body.files)) {
      req.log.warn({ userId }, "pages: POST /api/pages/:userId/versions validation failed: files must be an array");
      return reply.code(400).send({ error: "files must be an array" });
    }
    if (body.files.length > PAGE_VERSIONS_BATCH_CAP) {
      req.log.warn({ userId, count: body.files.length }, "pages: POST /api/pages/:userId/versions validation failed: too many files");
      return reply.code(400).send({ error: `files must not exceed ${PAGE_VERSIONS_BATCH_CAP} items` });
    }
    const files: unknown[] = body.files;
    const versions = await requestMapService(req).withStableRead<Record<string, string | null>>(userId, async () => {
    const out: Record<string, string | null> = {};
    for (const entry of files) {
      const nodeId = (entry as { nodeId?: unknown })?.nodeId;
      const file = (entry as { file?: unknown })?.file;
      if (typeof nodeId !== "string" || typeof file !== "string") continue;
      const key = `${nodeId}/${file}`;
      try {
        if (!isStoredNodeId(nodeId) || !BATCH_FILE_REGEX.test(file)) {
          out[key] = null;
          continue;
        }
        // V15：link 无独立文件，版本取自目标同名文件（否则 poller 误报 needsRefresh）
        let dirNodeId = nodeId;
        try {
          const raw = (await fse.readJson(
            path.join(dataDir, userId, "nodes", nodeId, "node.json"),
          )) as { link_target?: unknown };
          if (typeof raw?.link_target === "string" && isStoredNodeId(raw.link_target)) {
            dirNodeId = raw.link_target;
          }
        } catch {
          // node.json 不可读 ⇒ 按普通缺失处理（下方 pathExists 判空）
        }
        const relativePath = path.join("nodes", dirNodeId, file);
        const guardResult = validateSafePath(dataDir, userId, relativePath, "read");
        if (!guardResult.safe) {
          out[key] = null;
          continue;
        }
        const fullPath = path.join(dataDir, userId, relativePath);
        if (!(await fse.pathExists(fullPath))) {
          out[key] = null;
          continue;
        }
        const stat = await fse.stat(fullPath);
        out[key] = `${stat.mtimeMs}-${stat.size}`;
      } catch (err) {
        req.log.warn({ userId, nodeId, file, err }, "pages: version stat failed, reporting null");
        out[key] = null;
      }
    }
    return out;
    });
    return { versions };
  });
}
