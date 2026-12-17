/**
 * 自检修复工具 — archive_page / adopt_page / backfill_binding（L3 执行侧）。
 *
 *  - 只复用业务入口（`MapService.archiveHtmlFiles` / `adoptHtmlFiles` / `readNode+writeNode`），
 *    不另起一套 repair 语义，避免双写分叉。
 *  - 每次修盘走 `runRepairWithSnapshot`：修前 autoCommit 留 hash → 修 → 重跑
 *    对应探针复检，回执含 hash + 复检结论（回退走现成 history revert）。
 *  - A4 孤儿页两条分支：**认领（adopt，无损）** 与 **归档（archive，丢弃留底）**。
 *    默认走无损那一侧（孤儿最常见成因是"该登记没登记"）。归档默认拒绝动展示页；
 *    认领永不换页（`adoptHtmlFiles` 内 PageAdoptError）。
 *  - 工具层再加一道前置：只接受探针报出的孤儿文件，非孤儿直接拒绝。
 */

import { z } from "zod";
import { jsonSchema } from "ai";
import { isValidHtmlFilename, isValidNodeId } from "../path-guard.js";
import { findHtmlFiles, isBoundPrimaryStale, pickPrimaryHtmlFile } from "../../services/map/html-files.js";
import { GitStateService } from "../../services/git-state-service.js";
import { runRepairWithSnapshot } from "../../services/selfcheck/repair.js";
import {
  buildReport,
  listProbes,
  registerDefaultSelfchecks,
  renderMarkdownReport,
} from "../../services/selfcheck/index.js";
import { runProbes } from "../../services/selfcheck/runner.js";
import { runA1Probe } from "../../services/selfcheck/probes/a1-stale-binding.js";
import { runRepairAction, type RepairActionOutcome } from "../../services/selfcheck/repair-actions.js";
import type { ToolContext } from "./context.js";
import type { AgentToolDef, ToolResult } from "./types.js";

const archivePageArgsSchema = z.object({
  node_id: z.string().min(1),
  filenames: z.array(z.string().min(1)).min(1),
});

const archivePageInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "节点 id（须合法 node-id）" },
    filenames: {
      type: "array" as const,
      description: "要归档的孤儿文件名（必须出自 A4 finding 的 filenames，展示页会被拒绝）",
      items: { type: "string" as const },
    },
  },
  required: ["node_id", "filenames"],
  additionalProperties: false,
});

const adoptPageArgsSchema = z.object({
  node_id: z.string().min(1),
  filenames: z.array(z.string().min(1)).min(1),
  set_primary: z.boolean().optional(),
});

const adoptPageInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "节点 id（须合法 node-id）" },
    filenames: {
      type: "array" as const,
      description:
        "要认领的孤儿文件名（必须出自 A4 finding 的 filenames：磁盘顶层有但 html_files 没登记；已登记页与不存在的文件会被拒绝）",
      items: { type: "string" as const },
    },
    set_primary: {
      type: "boolean" as const,
      description:
        "是否把 primary_html_file 显式写成被认领的展示页。缺省 auto（仅当当前没有有效绑定时写，用于修半迁移状态）。展示页不在认领清单里会被拒绝——认领永不换页",
    },
  },
  required: ["node_id", "filenames"],
  additionalProperties: false,
});

const backfillBindingArgsSchema = z.object({
  node_id: z.string().min(1),
});

const backfillBindingInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "节点 id（A1 finding 的 nodeId）" },
  },
  required: ["node_id"],
  additionalProperties: false,
});

function gitOf(ctx: ToolContext, dataDir: string): GitStateService {
  return ctx.gitStateService ?? new GitStateService(dataDir);
}

/** 参数校验失败的统一回执。 */
function parseFailure(error: z.ZodError): ToolResult {
  return {
    success: false,
    result: "error",
    display: `参数校验失败: ${error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
  };
}

/**
 * 把动作执行结果映射成工具结果。
 * 执行本体在 `services/selfcheck/repair-actions.ts`（与 Debug 人工按钮共用同一个入口，
 * 避免"人工点的修复"和"LLM 调的修复"语义分叉）。
 */
function toToolResult(outcome: RepairActionOutcome): ToolResult {
  if (!outcome.ok) return { success: false, result: "error", display: outcome.display };
  return {
    success: true,
    result: "success",
    display: outcome.display,
    updated_nodes: [...outcome.updatedNodes],
    data: outcome.data,
  };
}

async function executeArchivePage(
  ctx: ToolContext,
  rawArgs: Record<string, unknown>,
): Promise<ToolResult> {
  const parsed = archivePageArgsSchema.safeParse(rawArgs);
  if (!parsed.success) return parseFailure(parsed.error);
  const { node_id: nodeId, filenames } = parsed.data;
  return toToolResult(
    await runRepairAction({
      dataDir: ctx.dataDir,
      userId: ctx.userId,
      action: "archive",
      nodeId,
      filenames,
      gitStateService: ctx.gitStateService,
    }),
  );
}

/**
 * adopt_page — A4 的**无损**修复分支：把一个"磁盘顶层有、html_files 没登记"的孤儿页登记进 html_files。
 *
 * 与 archive_page 的分工：孤儿页最常见的成因是"该登记没登记"（写入成功但 node.json 没跟上 /
 * 导入复制了文件没登记），不是"废弃副本"。拿不准时应该默认可逆的那一侧 ⇒ 认领。
 * 认领**永不换页**（只登记；仅当被认领文件就是当前展示页时才把绑定显式化）。
 */
async function executeAdoptPage(
  ctx: ToolContext,
  rawArgs: Record<string, unknown>,
): Promise<ToolResult> {
  const parsed = adoptPageArgsSchema.safeParse(rawArgs);
  if (!parsed.success) return parseFailure(parsed.error);
  const { node_id: nodeId, filenames, set_primary: setPrimary } = parsed.data;
  return toToolResult(
    await runRepairAction({
      dataDir: ctx.dataDir,
      userId: ctx.userId,
      action: "adopt",
      nodeId,
      filenames,
      setPrimary,
      gitStateService: ctx.gitStateService,
    }),
  );
}

async function executeBackfillBinding(
  ctx: ToolContext,
  rawArgs: Record<string, unknown>,
): Promise<ToolResult> {
  const parsed = backfillBindingArgsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      success: false,
      result: "error",
      display: `参数校验失败: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    };
  }
  const { userId, dataDir, mapService } = ctx;
  const { node_id: nodeId } = parsed.data;
  if (!isValidNodeId(nodeId)) {
    return { success: false, result: "error", display: `非法节点 id "${nodeId}"（须符合 node-id 约束）` };
  }
  const node = await mapService.readNode(userId, nodeId).catch(() => null);
  if (!node) {
    return { success: false, result: "error", display: `节点「${nodeId}」不存在` };
  }
  const diskTop = await findHtmlFiles(mapService.nodeDir(userId, nodeId));
  const derived = pickPrimaryHtmlFile(diskTop, nodeId);
  const bound = node.primary_html_file;
  const needsFix =
    isBoundPrimaryStale(node, diskTop) || ((bound === null || bound === undefined) && derived !== null);
  if (!needsFix) {
    return { success: true, result: "success", display: `节点「${nodeId}」绑定有效（${bound ?? "无页"}），无需修复`, updated_nodes: [nodeId] };
  }
  if (derived === null) {
    return { success: false, result: "error", display: `节点「${nodeId}」零页面，保持无绑定，不做修复` };
  }
  const before = typeof bound === "string" && bound.length > 0 ? bound : "（空）";
  const receipt = await runRepairWithSnapshot({
    git: gitOf(ctx, dataDir),
    userId,
    checkId: "A1",
    kind: "backfill",
    snapshotMessage: `selfcheck: pre-backfill ${nodeId}`,
    repair: async () => {
      const fresh = await mapService.readNode(userId, nodeId);
      fresh.primary_html_file = derived;
      await mapService.writeNode(userId, fresh);
      return `绑定 ${before} → ${derived}（派生页）`;
    },
    recheck: async () => {
      const findings = (await runA1Probe({ dataDir, userId })).filter((f) => f.evidence.nodeId === nodeId);
      return findings.length === 0
        ? { passed: true, detail: `重跑 A1：节点 ${nodeId} 绑定有效` }
        : { passed: false, detail: `重跑 A1：节点 ${nodeId} 仍失效` };
    },
  });
  const snapshotNote = receipt.snapshotTaken
    ? `修前快照 ${receipt.preCommitHash}（可回退）`
    : "注意：git 不可用，本次无修前快照";
  return {
    success: true,
    result: "success",
    display: `${receipt.repairDetail}。${snapshotNote}。复检${receipt.recheckPassed ? "通过" : "未通过"}：${receipt.recheckDetail}`,
    updated_nodes: [nodeId],
    data: {
      pre_commit_hash: receipt.preCommitHash,
      snapshot_taken: receipt.snapshotTaken,
      recheck_passed: receipt.recheckPassed,
    },
  };
}

export function makeSelfcheckRepairTools(ctx: ToolContext): Record<string, AgentToolDef> {
  return {
    archive_page: {
      description:
        "归档节点的孤儿页面（A4 修复工具）。只接受 A4 finding 里报出的孤儿文件名，把磁盘顶层多余页面移入 archive/ 并从 html_files 摘除，主页面与已登记页会被拒绝。修前自动留 Git 快照，修后重跑 A4 复检，回执含快照 hash 与复检结论。调用前必须经用户确认（含错位+方案+修复后效果）。",
      inputSchema: archivePageInputSchema,
      mapDirty: true,
      execute: async (rawArgs: Record<string, unknown>) => executeArchivePage(ctx, rawArgs),
    },
    adopt_page: {
      description:
        "认领节点的孤儿页面（A4 的**无损**修复工具）。只接受 A4 finding 里报出的孤儿文件名，把它们登记进 node.json 的 html_files；已登记页与不存在的文件会被拒绝。认领永不换页（仅当被认领文件就是当前展示页时把 primary_html_file 显式化）。修前自动留 Git 快照，修后重跑 A4 复检，回执含快照 hash 与复检结论。调用前必须经用户确认（含错位+方案+修复后效果）。拿不准这个文件是「该登记没登记」还是「废弃副本」时，优先认领（无损、可逆），确认是副本再改走 archive_page。",
      inputSchema: adoptPageInputSchema,
      mapDirty: true,
      execute: async (rawArgs: Record<string, unknown>) => executeAdoptPage(ctx, rawArgs),
    },
    backfill_binding: {
      description:
        "修复节点的失效绑定（A1 修复工具）。把 node.json 的 primary_html_file 指回派生显示页（stale 绑定与 null 半迁移都处理；零页面节点不动）。读侧本来就会回落显示，这个工具是把回落显式化。修前自动留 Git 快照，修后重跑 A1 复检。想换绑到别的页不要调这个，转人工。调用前必须经用户确认（含错位+方案+修复后效果）。",
      inputSchema: backfillBindingInputSchema,
      mapDirty: true,
      execute: async (rawArgs: Record<string, unknown>) => executeBackfillBinding(ctx, rawArgs),
    },
  };
}

/** 工具名集合（探针 finding 的 toolHint 指向必须在此集合内，L3 装配时校验）。 */
export const SELFCHECK_REPAIR_TOOL_NAMES: readonly string[] = ["archive_page", "adopt_page", "backfill_binding"];

const selfcheckRunArgsSchema = z.object({
  check_id: z.string().min(1).optional(),
  category: z.string().min(1).optional(),
});

const selfcheckRunInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    check_id: { type: "string" as const, description: "只跑单个探针（如 A4），缺省全量" },
    category: { type: "string" as const, description: "按分类跑（如 绑定、树），缺省全量" },
  },
  required: [],
  additionalProperties: false,
});

/**
 * selfcheck_run — 第一层只读自检（L0+L1+L2，不写盘，不调修复工具）。
 * 用户说“自检/健康检查”时调。输出 markdown 报告 + JSON findings（data.report），
 * B 类修复另调 archive_page/backfill_binding（需确认+快照）。
 */
export function makeSelfcheckRunTool(ctx: ToolContext): Record<string, AgentToolDef> {
  const { userId, dataDir } = ctx;
  return {
    selfcheck_run: {
      description:
        "运行只读自检（A4 孤儿页 / A1 绑定失效 / D1 parent 悬空等），返回诊断报告。只查不修，不动盘。用户说自检、健康检查、查一下数据有没有问题时调；修必须另调 adopt_page/archive_page/backfill_binding 且先经用户确认。",
      inputSchema: selfcheckRunInputSchema,
      readOnly: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = selfcheckRunArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            success: false,
            result: "error",
            display: `参数校验失败: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
          };
        }
        registerDefaultSelfchecks();
        let probes = listProbes();
        if (parsed.data.check_id) probes = probes.filter((p) => p.id === parsed.data.check_id);
        if (parsed.data.category) probes = probes.filter((p) => p.category === parsed.data.category);
        if (probes.length === 0) {
          return { success: false, result: "error", display: "没有匹配的探针（check_id/category 写错？）" };
        }
        const result = await runProbes(probes, { dataDir, userId });
        const report = buildReport(result.findings, { dataDir, userId });
        const markdown = renderMarkdownReport(report);
        return {
          success: true,
          result: "success",
          display: markdown,
          data: { report },
        };
      },
    },
  };
}

export function assertToolHintTarget(tool: string): void {
  if (!(SELFCHECK_REPAIR_TOOL_NAMES as readonly string[]).includes(tool)) {
    throw new Error(`selfcheck: toolHint 指向未知修复工具 "${tool}"（在册：${SELFCHECK_REPAIR_TOOL_NAMES.join("、")}）`);
  }
}
