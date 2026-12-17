/**
 * selfcheck/repair-actions.ts — 修盘动作的执行入口（LLM 工具 与 Debug 人工按钮**共用**）。
 *
 * 为什么独立成模块：同一个动作有两个入口——聊天里的 LLM 工具、Debug 自检页上的人工按钮。
 * 语义必须只有一份，否则"人工点的归档"和"LLM 调的归档"会慢慢分叉（拒绝理由、快照时机、
 * 复检判据任何一处不一致都会造成"UI 说修好了、LLM 说没修"这类无法对账的状态）。
 *
 * 本模块只做**动作编排**，不碰传输层：没有 Fastify、没有 ToolResult、没有 HTTP 语义。
 * 两端各自适配（工具映射成 ToolResult、路由映射成 HTTP 响应）。
 *
 * 铁律（继承 L3 修复执行器）：
 *  · 修前必须留 Git 快照（`runRepairWithSnapshot`），回执带 hash；
 *  · 只接受探针报出的孤儿文件（非孤儿一律拒绝，未动盘）；
 *  · 修后重跑对应探针复检，复检结论必须写进回执；
 *  · 复检不通过**不自动回滚**（现场留给用户，用修前 hash 走现成 history 回退）。
 */

import { isValidHtmlFilename, isValidNodeId } from "../../agents/path-guard.js";
import { MapService, PageAdoptError, PrimaryPageArchiveError } from "../map-service.js";
import { findHtmlFiles } from "../map/html-files.js";
import { GitStateService } from "../git-state-service.js";
import { runRepairWithSnapshot, type RepairReceipt } from "./repair.js";
import { runA4Probe } from "./probes/a4-orphan-pages.js";

/** 已实现的修盘动作。`relocate`（跨节点移交）/ `delete`（硬删）尚未实现，故不在联合里。 */
export type RepairActionKind = "adopt" | "archive";

export interface RepairActionRequest {
  readonly dataDir: string;
  readonly userId: string;
  readonly action: RepairActionKind;
  readonly nodeId: string;
  readonly filenames: readonly string[];
  /** 仅 adopt 使用：是否把 `primary_html_file` 显式写成被认领的展示页（缺省 auto）。 */
  readonly setPrimary?: boolean;
  /** 测试隔离用；缺省按 dataDir 新建。 */
  readonly gitStateService?: GitStateService;
}

export interface RepairActionOutcome {
  /** false = 被拒（参数/前置校验/服务层守卫），此时 display 是可读的拒绝理由，且**未动盘**。 */
  readonly ok: boolean;
  /** 一句话回执：修了什么 + 快照 + 复检结论；拒绝时是拒绝理由。 */
  readonly display: string;
  readonly updatedNodes: readonly string[];
  readonly data: Record<string, unknown>;
}

/** 复检：重跑 A4，该节点差值为 0 即通过（认领 / 归档共用同一判据）。 */
export async function recheckA4Node(args: {
  dataDir: string;
  userId: string;
  nodeId: string;
}): Promise<{ passed: boolean; detail: string }> {
  const findings = (await runA4Probe({ dataDir: args.dataDir, userId: args.userId })).filter(
    (f) => f.evidence.nodeId === args.nodeId,
  );
  if (findings.length === 0) return { passed: true, detail: `重跑 A4：节点 ${args.nodeId} 差值为 0` };
  const extra: Record<string, unknown> = findings[0].evidence.extra ?? {};
  const rest = Array.isArray(extra.orphanFiles)
    ? extra.orphanFiles.filter((f): f is string => typeof f === "string")
    : [];
  return { passed: false, detail: `重跑 A4：节点 ${args.nodeId} 仍有孤儿 ${rest.join("、")}` };
}

/**
 * 前置校验：只接受"磁盘顶层有、html_files 没登记"的孤儿文件。
 * 返回 null 表示通过，否则返回可读的拒绝理由。
 */
async function checkOrphansOnly(
  service: MapService,
  userId: string,
  nodeId: string,
  filenames: readonly string[],
): Promise<{ reason: string } | null> {
  const node = await service.readNode(userId, nodeId).catch(() => null);
  if (!node) return { reason: `节点「${nodeId}」不存在` };
  const diskTop = await findHtmlFiles(service.nodeDir(userId, nodeId));
  const registered = new Set(node.html_files ?? []);
  const nonOrphans = filenames.filter((f) => !diskTop.includes(f) || registered.has(f));
  if (nonOrphans.length === 0) return null;
  return {
    reason:
      `拒绝处理非孤儿文件：${nonOrphans.join("、")}（只有"磁盘顶层有但 html_files 没登记"的文件才需要修复；` +
      `已登记页不会被自动改动，不存在的文件也无从处理）`,
  };
}

/** 复检不通过时不自动回滚（现场留给用户，用修前 hash 走现成 history 回退），但必须把结论说清楚。 */
function outcomeFromReceipt(
  nodeId: string,
  receipt: RepairReceipt,
  extraData: Record<string, unknown>,
): RepairActionOutcome {
  const snapshotNote = receipt.snapshotTaken
    ? `修前快照 ${receipt.preCommitHash}（可回退）`
    : "注意：git 不可用，本次无修前快照";
  return {
    ok: true,
    display: `${receipt.repairDetail}。${snapshotNote}。复检${receipt.recheckPassed ? "通过" : "未通过"}：${receipt.recheckDetail}`,
    updatedNodes: [nodeId],
    data: {
      pre_commit_hash: receipt.preCommitHash,
      snapshot_taken: receipt.snapshotTaken,
      recheck_passed: receipt.recheckPassed,
      recheck_detail: receipt.recheckDetail,
      ...extraData,
    },
  };
}

/**
 * 执行一次修盘动作。
 *
 * 拒绝一律走"返回 ok:false"（而不是抛错）：拒绝是**预期路径**（用户点了不该点的按钮、
 * LLM 猜错了文件名），路由/工具需要把理由原样转达，而不是变成 500。
 * 只有真正的意外（写盘 IO 错误等）才抛出。
 */
export async function runRepairAction(req: RepairActionRequest): Promise<RepairActionOutcome> {
  const { dataDir, userId, action, nodeId, filenames, setPrimary } = req;

  if (!isValidNodeId(nodeId)) {
    return { ok: false, display: `非法节点 id "${nodeId}"（须符合 node-id 约束）`, updatedNodes: [], data: {} };
  }
  if (filenames.length === 0) {
    return { ok: false, display: "文件名清单为空，无可修复对象", updatedNodes: [], data: {} };
  }
  for (const f of filenames) {
    if (!isValidHtmlFilename(f)) {
      return {
        ok: false,
        display: `非法文件名 "${f}"（拒绝路径穿越/绝对路径）`,
        updatedNodes: [],
        data: {},
      };
    }
  }

  const service = new MapService(dataDir);
  const notOrphan = await checkOrphansOnly(service, userId, nodeId, filenames);
  if (notOrphan) return { ok: false, display: notOrphan.reason, updatedNodes: [], data: {} };

  const git = req.gitStateService ?? new GitStateService(dataDir);
  try {
    const receipt = await runRepairWithSnapshot({
      git,
      userId,
      checkId: "A4",
      kind: action,
      snapshotMessage: `selfcheck: pre-${action} ${nodeId} ${filenames.join(",")}`,
      repair: async () => {
        if (action === "archive") {
          const results = await service.archiveHtmlFiles(userId, nodeId, filenames);
          const archived = results.filter((r) => r.archived).map((r) => r.filename);
          const skipped = results.filter((r) => !r.archived).map((r) => `${r.filename}(${r.skipReason ?? "skip"})`);
          return `归档 ${archived.length} 个：${archived.join("、") || "无"}${skipped.length > 0 ? `；跳过 ${skipped.join("、")}` : ""}（移入 archive/，可恢复）`;
        }
        const result = await service.adoptHtmlFiles(userId, nodeId, filenames, { setPrimary });
        const bindingNote = result.bindingWritten
          ? `，并把展示页绑定显式写成 ${result.primaryAfter}`
          : "，绑定与展示页未动";
        return `认领 ${result.filenames.length} 个：${result.filenames.join("、")}（已登记进 html_files${bindingNote}）`;
      },
      recheck: () => recheckA4Node({ dataDir, userId, nodeId }),
    });

    const extraData: Record<string, unknown> =
      action === "adopt" ? { adopted: [...filenames] } : { archived: [...filenames] };
    return outcomeFromReceipt(nodeId, receipt, extraData);
  } catch (err) {
    if (err instanceof PrimaryPageArchiveError) {
      return {
        ok: false,
        display: `拒绝归档当前展示页 "${err.info.filename}"（归档的意义是清理不是换页；要换页请先用 update_node + switch_display_page 写入新页）。未动盘，无需回退。`,
        updatedNodes: [],
        data: {},
      };
    }
    if (err instanceof PageAdoptError) {
      return { ok: false, display: `拒绝认领 "${err.info.filename}"：${err.message}。未动盘，无需回退。`, updatedNodes: [], data: {} };
    }
    throw err;
  }
}
