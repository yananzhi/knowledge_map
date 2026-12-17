import type { FastifyInstance } from "fastify";
import { ZodError } from "zod";
import AdmZip from "adm-zip";
import { safeFilenameSegment, type LinkExportMode } from "@knowledge-world/shared";
import type { PlanPackageKind } from "@knowledge-world/shared";
import { upgradeManifest } from "../services/share-migrators.js";
import { ShareService } from "../services/share-service.js";
import { MapScopeError, httpStatusForMapError } from "../services/knowledge-maps/errors.js";
import { updateOperation } from "../services/knowledge-maps/operation-service.js";
import {
  createZipImportPreview,
  finalizeZipImport,
  readZipImportResult,
  resetZipImportAfterRollback,
  sha256Buffer,
  targetStateDigest,
  verifyZipImportBinding,
} from "../services/knowledge-maps/zip-import-service.js";
import {
  mapScopeOf,
  markMapScoped,
  requestGitService,
  requestMapService,
} from "./request-scope.js";

/** V15 link 导出模式 query 解析：缺省=keep；非法值返回 null（路由回 400）。 */
function parseLinkMode(raw: unknown): LinkExportMode | undefined | null {
  if (raw === undefined) return undefined;
  if (raw === "keep" || raw === "materialize" || raw === "skeleton") return raw;
  return null;
}

/** 计划导出降级说明的响应头名（服务端 → 客户端的唯一非 body 通道）。 */
export const PLAN_EXPORT_NOTE_HEADER = "X-Export-Note";
/** 计划导出死链数的响应头名（部分死链静默即 bug，见设计 4）。 */
export const PLAN_EXPORT_DEAD_LINKS_HEADER = "X-Dead-Links";
/** 计划导出实际包形态的响应头名（供前端校正文件名，降级时与请求参数不一致）。 */
export const PLAN_EXPORT_KIND_HEADER = "X-Actual-Kind";

export interface PlanExportErrorMapping {
  status: 400 | 404 | 500;
  message: string;
}

/**
 * 计划导出错误分类（设计 §3.5）。
 * - 计划缺失 → 404
 * - 未来包格式版本 → 400，中文「请升级应用」
 * - 数据非法（zod 校验）→ 400，带上具体校验问题
 * - 其余 → 500 兜底
 *
 * 说明：导出路径读的是本机学习计划文件，正常链路不会产生 format_version 错；
 * 该分支是为「同一分类器将来被导入分支复用」（Step 3 的 parsePackage/parsePlanPackage
 * 会真的抛 upgrade required）预留的，此处以纯函数形式单测，不在 HTTP 层伪造输入。
 */
export function classifyPlanExportError(err: unknown): PlanExportErrorMapping {
  if (err instanceof ZodError) {
    const issues = err.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    return { status: 400, message: `无效计划包：${issues}` };
  }
  const message = err instanceof Error ? err.message : String(err);
  // 只认服务层约定的缺失文案前缀：`includes("not found")` 会把「内部错误里恰好含 not found」
  // （如 readFullMap 的 ENOENT）误判成 404，客户端会以为计划不存在（S19 契约：`Plan not found: {id}`）。
  if (message.startsWith("Plan not found")) {
    return { status: 404, message };
  }
  if (message.includes("upgrade required")) {
    return { status: 400, message: "包格式版本高于当前应用支持的版本，请升级应用后再试" };
  }
  return { status: 500, message };
}

/** with_pages 查询参数：契约只认 0/1；缺省等价 0（纯计划包）。 */
export function parseWithPages(raw: unknown): boolean | null {
  if (raw === undefined) return false;
  if (raw === "0") return false;
  if (raw === "1") return true;
  return null;
}

const EXPORT_DIGEST_RE = /^[a-f0-9]{64}$/;

function parseExpectedDigest(raw: unknown): string | undefined | null {
  if (raw === undefined) return undefined;
  return typeof raw === "string" && EXPORT_DIGEST_RE.test(raw) ? raw : null;
}

function exportErrorStatus(message: string): number {
  if (message.includes("导出内容已变化")) return 409;
  if (message.includes("导出包条目过多") || message.includes("导出内容过大") || message.includes("无法重新导入")) {
    return 400;
  }
  return 500;
}

/**
 * 计划包 preview / import 的错误 → HTTP 映射（设计 §3.5）。
 * - ZodError（`plan.json` / manifest schema 失败）→ 400 中文并点名字段，不把 zod 的 JSON 原始串甩给用户；
 * - 未来包格式版本 → 400 中文「请升级应用」；
 * - 其余（坏 ZIP、缺 plan.json、编号非法…）→ 400，沿用服务层可读错误。
 *
 * 与 `classifyPlanExportError` 的差别：导入是纯写请求，没有"计划不存在"语义，
 * 也没有可回退的服务端 5xx 面（客户端契约按 400 识别校验失败），故恒 400。
 */
export function classifyImportError(err: unknown): PlanExportErrorMapping {
  if (err instanceof ZodError) {
    const issues = err.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    return { status: 400, message: `无效计划包：${issues}` };
  }
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes("upgrade required")) {
    return { status: 400, message: "包格式版本高于当前应用支持的版本，请升级应用后再试" };
  }
  return { status: 400, message };
}

/**
 * 下载文件名里的计划 id 只保留安全 ASCII（实现见 `@knowledge-world/shared` 的
 * `safeFilenameSegment`——前后端必须同一套规则，否则浏览器存下的名字与服务端声明的对不上）。
 * 不净化的后果：含 `"` ⇒ quoted-string 被提前闭合，文件名错乱；
 * 含 CR/LF ⇒ Node 拒绝该 header 值（ERR_INVALID_CHAR），整个导出变 500。
 * 常规 id（`plan-xxx`）不受影响。
 */

export async function shareRoutes(app: FastifyInstance): Promise<void> {
  markMapScoped(app);

  /** Read-only export preview (same entries/manifest as the download). */
  app.get("/api/share/:userId/export-preview/:nodeId", async (req, reply) => {
    const { userId, nodeId } = req.params as { userId: string; nodeId: string };
    const shareService = new ShareService(requestMapService(req));
    const linkMode = parseLinkMode((req.query as { link_mode?: unknown }).link_mode);
    if (linkMode === null) {
      req.log.warn({ userId, nodeId, link_mode: (req.query as { link_mode?: unknown }).link_mode }, "share: GET export-preview invalid link_mode");
      return reply.code(400).send({ error: "Invalid link_mode: 仅支持 keep/materialize/skeleton" });
    }
    try {
      return await shareService.previewExport(userId, nodeId, linkMode ? { linkMode } : undefined);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Export preview failed";
      const status = message.includes("not found") ? 404 : exportErrorStatus(message);
      if (status === 500) req.log.error({ userId, nodeId, err }, "share: GET export-preview failed");
      else req.log.warn({ userId, nodeId, err }, "share: GET export-preview rejected");
      return reply.code(status).send({ error: message });
    }
  });

  /** Export a subtree (or the full map when nodeId === "root") as a ZIP. */
  app.get("/api/share/:userId/export/:nodeId", async (req, reply) => {
    const { userId, nodeId } = req.params as { userId: string; nodeId: string };
    const shareService = new ShareService(requestMapService(req));
    const linkMode = parseLinkMode((req.query as { link_mode?: unknown }).link_mode);
    if (linkMode === null) {
      req.log.warn({ userId, nodeId, link_mode: (req.query as { link_mode?: unknown }).link_mode }, "share: GET export invalid link_mode");
      return reply.code(400).send({ error: "Invalid link_mode: 仅支持 keep/materialize/skeleton" });
    }
    const expectedDigest = parseExpectedDigest(
      (req.query as { expected_digest?: unknown }).expected_digest,
    );
    if (expectedDigest === null) {
      req.log.warn({ userId, nodeId }, "share: GET export invalid expected_digest");
      return reply.code(400).send({ error: "Invalid expected_digest" });
    }
    try {
      const zipBuffer = await shareService.exportSubtree(userId, nodeId, {
        ...(linkMode ? { linkMode } : {}),
        ...(expectedDigest ? { expectedDigest } : {}),
      });
      const filename = nodeId === "root"
        ? "knowledge-map-share.zip"
        : `${nodeId}-share.zip`;
      return reply
        .header("Content-Type", "application/zip")
        .header("Content-Disposition", `attachment; filename="${filename}"`)
        .send(zipBuffer);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Export failed";
      const status = exportErrorStatus(message);
      if (status === 500) req.log.error({ userId, nodeId, err }, "share: GET export failed");
      else req.log.warn({ userId, nodeId, err }, "share: GET export rejected");
      return reply.code(status).send({ error: message });
    }
  });

  /** Export the full knowledge map as a ZIP. */
  app.get("/api/share/:userId/export-full", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const shareService = new ShareService(requestMapService(req));
    const linkMode = parseLinkMode((req.query as { link_mode?: unknown }).link_mode);
    if (linkMode === null) {
      req.log.warn({ userId, link_mode: (req.query as { link_mode?: unknown }).link_mode }, "share: GET export-full invalid link_mode");
      return reply.code(400).send({ error: "Invalid link_mode: 仅支持 keep/materialize/skeleton" });
    }
    const expectedDigest = parseExpectedDigest(
      (req.query as { expected_digest?: unknown }).expected_digest,
    );
    if (expectedDigest === null) {
      req.log.warn({ userId }, "share: GET export-full invalid expected_digest");
      return reply.code(400).send({ error: "Invalid expected_digest" });
    }
    try {
      const zipBuffer = await shareService.exportFullMap(userId, {
        ...(linkMode ? { linkMode } : {}),
        ...(expectedDigest ? { expectedDigest } : {}),
      });
      return reply
        .header("Content-Type", "application/zip")
        .header("Content-Disposition", `attachment; filename="knowledge-map-share.zip"`)
        .send(zipBuffer);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Export failed";
      const status = exportErrorStatus(message);
      if (status === 500) req.log.error({ userId, err }, "share: GET export-full failed");
      else req.log.warn({ userId, err }, "share: GET export-full rejected");
      return reply.code(status).send({ error: message });
    }
  });

  /**
   * Export a learning plan as a ZIP (`with_pages=0` 纯计划包 / `=1` 含页面包)。
   *
   * 挂在 `/api/share` 前缀而非 `/api/learning-plans`：后者已有参数路由
   * `GET /api/learning-plans/:userId/:planId`，字面段 `export-plan` 会被它吞掉
   * 变成 planId（设计 C15）。本路由注册在 share 前缀下，且路径段
   * `export-plan` 与既有 `export` / `export-full` 均为不同的字面段，互不遮蔽。
   */
  app.get("/api/share/:userId/export-plan-preview/:planId", async (req, reply) => {
    const { userId, planId } = req.params as { userId: string; planId: string };
    const shareService = new ShareService(requestMapService(req));
    const withPages = parseWithPages((req.query as { with_pages?: unknown }).with_pages);
    if (withPages === null) {
      req.log.warn({ userId, planId }, "share: GET export-plan-preview invalid with_pages");
      return reply.code(400).send({ error: "Invalid with_pages value: 仅支持 0 或 1" });
    }
    try {
      return await shareService.previewPlanExport(userId, planId, withPages);
    } catch (err) {
      const { status: classified, message } = classifyPlanExportError(err);
      const status = message.includes("导出内容已变化") ? 409
        : message.includes("导出包条目过多") || message.includes("导出内容过大") || message.includes("无法重新导入")
          ? 400
          : classified;
      if (status >= 500) req.log.error({ userId, planId, err }, "share: GET export-plan-preview failed");
      else req.log.warn({ userId, planId, err }, "share: GET export-plan-preview rejected");
      return reply.code(status).send({ error: message });
    }
  });

  app.get("/api/share/:userId/export-plan/:planId", async (req, reply) => {
    const { userId, planId } = req.params as { userId: string; planId: string };
    const shareService = new ShareService(requestMapService(req));
    const withPages = parseWithPages((req.query as { with_pages?: unknown }).with_pages);
    if (withPages === null) {
      req.log.warn(
        { userId, planId, withPages: (req.query as { with_pages?: unknown }).with_pages },
        "share: GET export-plan — invalid with_pages query param",
      );
      return reply.code(400).send({ error: "Invalid with_pages value: 仅支持 0 或 1" });
    }
    const expectedDigest = parseExpectedDigest(
      (req.query as { expected_digest?: unknown }).expected_digest,
    );
    if (expectedDigest === null) {
      req.log.warn({ userId, planId }, "share: GET export-plan invalid expected_digest");
      return reply.code(400).send({ error: "Invalid expected_digest" });
    }

    try {
      const result = await shareService.exportSubtreePlan(
        userId,
        planId,
        withPages,
        expectedDigest ? { expectedDigest } : undefined,
      );
      // 文件名按**实际包形态**取：零页面自动降级后内容是纯计划包，就不能再叫 with-pages
      const fileBase = safeFilenameSegment(planId);
      const filename = result.downgraded
        ? `${fileBase}-plan.zip`
        : withPages
          ? `${fileBase}-plan-with-pages.zip`
          : `${fileBase}-plan.zip`;
      if (result.note) {
        req.log.warn(
          { userId, planId, note: result.note, deadLinks: result.deadLinks },
          "share: GET export-plan — downgraded to plan-only package",
        );
      }
      reply
        .header("Content-Type", "application/zip")
        .header("Content-Disposition", `attachment; filename="${filename}"`)
        .header(PLAN_EXPORT_KIND_HEADER, result.downgraded ? "plan" : withPages ? "plan-with-pages" : "plan");
      // 只在真的降级时挂说明头：空值头对调用方是噪声，也让"有没有降级"只能靠值判断
      if (result.note) reply.header(PLAN_EXPORT_NOTE_HEADER, result.note);
      // 部分死链（未降级但缺页）同样告知：否则包静默缺页而客户端无从得知
      if (result.deadLinks > 0) reply.header(PLAN_EXPORT_DEAD_LINKS_HEADER, String(result.deadLinks));
      return reply.send(result.buffer);
    } catch (err) {
      const classified = classifyPlanExportError(err);
      const status = classified.message.includes("导出内容已变化") ? 409
        : classified.message.includes("导出包条目过多")
          || classified.message.includes("导出内容过大")
          || classified.message.includes("无法重新导入")
          ? 400
          : classified.status;
      const { message } = classified;
      if (status === 404) {
        req.log.warn({ userId, planId }, `share: GET export-plan — ${message}`);
      } else if (status === 400) {
        req.log.warn({ userId, planId, err }, `share: GET export-plan — invalid request: ${message}`);
      } else {
        req.log.error({ userId, planId, err }, "share: GET export-plan failed");
      }
      return reply.code(status).send({ error: message });
    }
  });

  /** Preview an import: accept a raw ZIP body, return conflict/id-map metadata.
   *  `id_prefix` / `parent_id` 可经 query 传入（与 import 同口径）：预览必须与写入用同一套编号判定，
   *  否则带前缀导入时预览撒谎；parent_id 供计划包预告 parent_fallback。 */
  app.post("/api/share/:userId/preview", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const shareService = new ShareService(requestMapService(req));
    const query = req.query as { id_prefix?: string; parent_id?: string };
    const body = req.body as Buffer;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      req.log.warn({ userId, hasBody: !!body }, "share: POST preview missing zip body");
      return reply.code(400).send({ error: "zip body is required" });
    }
    try {
      // 先嗅清单类型再分派：只解一次 zip 就能决定走哪条解析路（不靠"老路抛错再重试"，
      // 否则大包会被解两遍 —— 设计 G04）
      const kind = peekPackageKind(body);
      const previewOpts = {
        ...(query.id_prefix ? { id_prefix: query.id_prefix } : {}),
        ...(query.parent_id ? { parent_id: query.parent_id } : {}),
      };
      if (kind !== null && kind !== "subtree") {
        const preview = await shareService.previewPlanImport(userId, body, previewOpts);
        const scope = mapScopeOf(req);
        if (scope?.layout === "v1" && scope.mapId && scope.space && scope.entry) {
          const parentId = query.parent_id ?? "root";
          const packageDigest = sha256Buffer(body);
          const targetDigest = await targetStateDigest(
            requestMapService(req),
            scope.mapId,
            parentId,
          );
          const created = await createZipImportPreview({
            space: scope.space,
            mapId: scope.mapId,
            mapName: scope.entry.name,
            parentId,
            packageDigest,
            targetDigest,
            ...(query.id_prefix ? { idPrefix: query.id_prefix } : {}),
            preview,
          });
          return {
            ...preview,
            target_map_id: scope.mapId,
            target_map_name: scope.entry.name,
            parent_id: parentId,
            package_digest: packageDigest,
            preview_token: created.preview.preview_token,
            operation_id: created.operation.operation_id,
          };
        }
        return preview;
      }
      const preview = await shareService.previewImport(userId, body, previewOpts);
      const scope = mapScopeOf(req);
      if (scope?.layout === "v1" && scope.mapId && scope.space && scope.entry) {
        const parentId = query.parent_id ?? "root";
        const packageDigest = sha256Buffer(body);
        const targetDigest = await targetStateDigest(
          requestMapService(req),
          scope.mapId,
          parentId,
        );
        const created = await createZipImportPreview({
          space: scope.space,
          mapId: scope.mapId,
          mapName: scope.entry.name,
          parentId,
          packageDigest,
          targetDigest,
          ...(query.id_prefix ? { idPrefix: query.id_prefix } : {}),
          preview,
        });
        return {
          ...preview,
          target_map_id: scope.mapId,
          target_map_name: scope.entry.name,
          parent_id: parentId,
          package_digest: packageDigest,
          preview_token: created.preview.preview_token,
          operation_id: created.operation.operation_id,
        };
      }
      return preview;
    } catch (err) {
      const { message } = classifyImportError(err);
      req.log.warn({ userId, err }, `share: POST preview — invalid package: ${message}`);
      return reply.code(400).send({ error: message });
    }
  });

  /** Import a ZIP package. parent_id and optional id_prefix come via query params
   *  (the body is a raw binary ZIP, so JSON fields cannot ride along). */
  app.post("/api/share/:userId/import", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const shareService = new ShareService(requestMapService(req));
    const gitStateService = requestGitService(req);
    const query = req.query as {
      parent_id?: string;
      id_prefix?: string;
      operation_id?: string;
      preview_token?: string;
    };
    const body = req.body as Buffer;
    if (!query.parent_id) {
      req.log.warn({ userId }, "share: POST import missing parent_id query param");
      return reply.code(400).send({ error: "parent_id query param is required" });
    }
    if (!Buffer.isBuffer(body) || body.length === 0) {
      req.log.warn({ userId, hasBody: !!body }, "share: POST import missing zip body");
      return reply.code(400).send({ error: "zip body is required" });
    }
    const kind = peekPackageKind(body);
    const isPlanPackage = kind !== null && kind !== "subtree";
    // 上面的守卫已保证非空；闭包里 TS 无法沿用收窄，这里显式取成 string。
    const parentId = query.parent_id;
    const scope = mapScopeOf(req);
    const boundOperationId =
      scope?.layout === "v1" && scope.mapId && scope.space && query.operation_id && query.preview_token
        ? query.operation_id
        : null;
    // 声明在 try 外：catch 需要它判断能否回滚（try 内 const 在 catch 不可见）。
    let preCommit: { hash: string } | null = null;
    // 只有本请求真的把操作推进到 committing（磁盘可能已被改动）之后，失败才允许改写操作状态。
    // 校验期错误（token/摘要/父节点）时磁盘没有改动，把 prepared 判成 failed 会让用户
    // 拿正确参数重试也永久 409；已完成的操作更不能因“结果记录缺失”被降级。
    let boundStarted = false;

    const runImport = async (): Promise<unknown> => {
      try {
        if (boundOperationId && scope?.layout === "v1" && scope.mapId && scope.space) {
          const packageDigest = sha256Buffer(body);
          const targetDigest = await targetStateDigest(
            requestMapService(req),
            scope.mapId,
            parentId,
          );
          const verified = await verifyZipImportBinding({
            space: scope.space,
            operationId: boundOperationId,
            previewToken: query.preview_token as string,
            mapId: scope.mapId,
            parentId,
            packageDigest,
            targetDigest,
            ...(query.id_prefix ? { idPrefix: query.id_prefix } : {}),
          });
          if (verified.operation.status === "completed") {
            const existing = await readZipImportResult(scope.space, boundOperationId);
            if (!existing) {
              throw new MapScopeError("OPERATION_CONFLICT", "操作已完成但结果记录缺失", {
                operationId: boundOperationId,
              });
            }
            return {
              ...existing.result,
              operation_id: boundOperationId,
              commit_hash: existing.commitHash ?? verified.operation.target_commit,
              post_commit_hash: existing.postCommitHash ?? verified.operation.target_commit,
            };
          }
          if (verified.operation.status !== "prepared") {
            throw new MapScopeError(
              "OPERATION_CONFLICT",
              `操作状态不可导入（${verified.operation.status}）`,
              { operationId: boundOperationId, status: verified.operation.status },
            );
          }
          await updateOperation(scope.space, boundOperationId, { status: "committing" });
          boundStarted = true;
        }

        // Git commit before import — snapshot so state can be restored.
        // 快照在**写入之前**：`autoCommitIfAvailable` 真出错会抛，此时下面的写入根本不会执行
        // （路由 catch 直接返回 400），不会出现"没快照却已经落盘"的裸写。
        // 注意：git 不可用时它按契约返回 null（仓库既有的优雅降级，见 git-state-service 注释），
        // 这种情形下导入照常可用、只是没有版本历史可回退。
        preCommit = await gitStateService.autoCommitIfAvailable(userId, "pre-import: 导入前快照");

        const result = isPlanPackage
          ? await shareService.importPlanPackage(userId, body, parentId, {
              id_prefix: query.id_prefix,
            })
          : await shareService.forkSubtree(userId, body, parentId, {
              id_prefix: query.id_prefix,
            });

        // Git commit after import — snapshot the imported state
        const labelSummary = result.root_labels?.length
          ? result.root_labels.join("、")
          : `${result.imported_count} 个节点`;
        const postCommit = await gitStateService.autoCommitIfAvailable(userId, `post-import: ${labelSummary}`);

        if (boundOperationId && scope?.layout === "v1" && scope.mapId && scope.space) {
          await finalizeZipImport(scope.space, {
            operationId: boundOperationId,
            mapId: scope.mapId,
            parentId: parentId,
            summary: `导入 ${result.imported_count} 个节点到「${scope.entry?.name ?? scope.mapId}」`,
            result,
            commitHash: preCommit?.hash ?? null,
            postCommitHash: postCommit?.hash ?? null,
          });
        }

        return {
          ...result,
          ...(boundOperationId ? { operation_id: boundOperationId } : {}),
          commit_hash: preCommit?.hash ?? null,
          post_commit_hash: postCommit?.hash ?? null,
        };
      } catch (err) {
        // 阶段一内爆可能已落下孤儿容器/半截页面：有导入前快照就地回滚（失败只记日志，不掩盖原错）；
        // 无快照（git 不可用降级）则在文案注明，避免用户误以为“写入前失败”而重复导入。
        if (preCommit?.hash) {
          try {
            await gitStateService.resetToCommit(userId, preCommit.hash);
          } catch (resetErr) {
            req.log.warn({ userId, err: resetErr }, "share: POST import — rollback to pre-import snapshot failed");
          }
        }
        if (boundStarted && boundOperationId && scope?.layout === "v1" && scope.space) {
          if (preCommit?.hash) {
            await resetZipImportAfterRollback(
              scope.space,
              boundOperationId,
              "导入失败，已回滚；可修正后重试",
            ).catch(() => undefined);
          } else {
            await updateOperation(scope.space, boundOperationId, {
              status: "failed",
              error: "导入失败且无快照可回滚",
            }).catch(() => undefined);
          }
        }
        if (err instanceof MapScopeError) {
          req.log.warn(
            { userId, parentId: parentId, code: err.code, err },
            `share: POST import — ${err.message}`,
          );
          return reply.code(httpStatusForMapError(err.code)).send({
            error: err.message,
            code: err.code,
          });
        }
        const { message } = classifyImportError(err);
        const suffix = preCommit?.hash ? "" : "（无导入前快照可回滚）";
        req.log.warn({ userId, parentId: parentId, err }, `share: POST import — failed: ${message}`);
        return reply.code(400).send({ error: `${message}${suffix}` });
      }
    };

    // 同一 operationId 的并发导入必须串行：先到者把操作推到 committing 并落盘，
    // 后到者进锁后重读记录即命中「已完成 → 返回原结果」，否则会重复导入同一份包。
    if (boundOperationId) {
      return requestMapService(req).withWriteLock(userId, runImport);
    }
    return runImport();
  });
}

/**
 * 只读 `manifest.json` 嗅包类型：决定 preview/import 走子树路还是计划包路。
 *
 * 读了清单就不再让 `parsePackage`/`parsePlanPackage` 各自再解一遍包（设计 G04）。
 * 版本门错误（`not supported`/`upgrade required`）**重抛**：吞成 null 会把计划包未来版本
 * 误分派到子树路。其它坏包错误返 null，由正式解析器给出更准确的诊断。
 * 导出供单测锁定分派语义。
 */
export function peekPackageKind(zipBuffer: Buffer): PlanPackageKind | null {
  try {
    const entry = new AdmZip(zipBuffer).getEntry("manifest.json");
    if (!entry) return null;
    const manifest = upgradeManifest(JSON.parse(entry.getData().toString("utf-8")));
    return manifest.kind;
  } catch (err) {
    // 版本门错误必须重抛（由 classifier 转中文升级提示）：吞成 null 会把计划包未来版本
    // 误分派到子树路，用户看到的是风马牛不相及的解析错。其它坏包错误仍返 null，
    // 由正式解析器给出更准确的诊断。
    const message = err instanceof Error ? err.message : String(err);
    if (/not supported|upgrade required/.test(message)) throw err;
    return null;
  }
}
