/**
 * batch-terminal-followup.ts — M8 S-N1 通道 A：后台 batch 终态回推（零 LLM 调用）。
 *
 * 决策流唯一权威版本见 M8 详细设计 §2.2.2；文案模板见 §2.2.3；marker 见 §2.2.4。
 * fail-open：任何失败（读盘/append/抢锁）只记日志，绝不抛错崩 Turn。
 * 同一批次通知串行，防里程碑与终态并发覆盖会话或 marker。
 */
import fse from "fs-extra";
import path from "node:path";
import { createHash } from "node:crypto";
import type { TaskBatch } from "@knowledge-world/shared";
import { ChatService } from "../../services/chat-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { atomicRename } from "../../services/concurrency/atomic-rename.js";
import { WriteLock } from "../../services/concurrency/write-lock.js";
import { logWarn } from "../../services/logger.js";
import { CANCEL_TASK_REPORT } from "./background-batch.js";

export interface BatchTerminalFailedTask {
  readonly taskId: string;
  /** 人类可读标签：spec.description 截断（≤20 字），缺失回落 taskId。 */
  readonly label: string;
  /** 当前执行路径缺少能力时，保留可供主 Agent 接手的动作与原因。 */
  readonly capabilityMissing?: { readonly action: string; readonly reason: string };
}

export interface BatchTerminalSummary {
  readonly batchId: string;
  readonly status: "completed" | "failed";
  readonly succeeded: number;
  readonly failed: readonly BatchTerminalFailedTask[];
  readonly cancelled: number;
  /** 直接可 append 的 assistant 消息正文（M8 §2.2.3 模板）。 */
  readonly content: string;
  /** 供唤醒 turn 用的系统提示（M8 §2.3.3）；纯回推时不消费。 */
  readonly wakePrompt: string;
}

export interface BatchTerminalDeps {
  readonly userId: string;
  readonly dataDir: string;
  /** 缺省 new ChatService(dataDir)；测试注入。 */
  readonly chatService?: ChatService;
  /** 缺省 new TaskBatchService(dataDir)；测试注入。 */
  readonly taskService?: TaskBatchService;
  /**
   * 唤醒通道（S-N2 注入）。返回 true = 已唤醒 ⇒ 跳过回推（避免双报）。
   * 缺席 ⇒ 只回推（S-N1 单独可交付）。抛错 ⇒ fail-open，继续回推。
   */
  readonly wake?: (summary: BatchTerminalSummary) => Promise<boolean>;
  readonly onWarn?: (message: string, ctx: Record<string, unknown>) => void;
}

export type BatchTerminalOutcome =
  | "reported"
  | "woke"
  | "skipped-not-terminal"
  | "skipped-already"
  | "skipped-pure-cancel"
  | "skipped-no-session"
  | "skipped-missing"
  | "failed";

/** marker 文件名：tasks/{batchId}.terminal-reported.json（旁路，非 schema）。 */
export function terminalMarkerPath(dataDir: string, userId: string, batchId: string): string {
  return path.join(dataDir, userId, "tasks", `${batchId}.terminal-reported.json`);
}

/** marker 全形（终态 channel + S-N1b milestones 共存；读-改-写合并，防字段互覆盖）。 */
interface TerminalMarker {
  readonly ver: 1;
  readonly batchId: string;
  /** 终态通道。存在即"已终态上报"（reportBatchTerminal 的幂等判据只认它）。 */
  readonly channel?: string;
  readonly reportedAt?: string;
  readonly milestones?: {
    readonly planned?: string;
    readonly reviewing?: readonly string[];
  };
}

const markerWriteLock = new WriteLock();

async function readMarker(markerPath: string): Promise<TerminalMarker | null> {
  try {
    const raw = (await fse.readJson(markerPath)) as Partial<TerminalMarker>;
    if (!raw || typeof raw !== "object" || raw.ver !== 1) return null;
    return raw as TerminalMarker;
  } catch {
    return null;
  }
}

/** 按 code point 截断（中文不拦腰）。 */
function truncateCp(s: string, n: number): string {
  const chars = [...s];
  return chars.length > n ? chars.slice(0, n).join("") : s;
}

/** report 首行（≤60 字），缺失回落 "无报告"。 */
function firstReportLine(task: { readonly result?: { readonly report?: string } }): string {
  const first = (task.result?.report ?? "").split("\n")[0]?.trim() ?? "";
  return truncateCp(first || "无报告", 60);
}

/** labelOf：spec.description 截断 20 字（按 code point），缺失/空白回落 taskId。 */
export function labelOfTask(
  task: { readonly id: string; readonly spec?: { readonly description?: string } },
): string {
  const raw = task.spec?.description?.trim() ?? "";
  if (!raw) return task.id;
  const chars = [...raw];
  return chars.length > 20 ? chars.slice(0, 20).join("") : raw;
}

/** 纯函数：终态批次 → 摘要；纯取消/无任务 → null。 */
export function buildBatchTerminalSummary(batch: TaskBatch): BatchTerminalSummary | null {
  const succeededTasks: string[] = [];
  const failed: BatchTerminalFailedTask[] = [];
  let cancelled = 0;
  for (const task of Object.values(batch.tasks)) {
    if (task.id === batch.rootTaskId) continue;
    if (task.status === "completed") {
      succeededTasks.push(task.id);
    } else if (task.status === "failed") {
      if ((task.result?.report ?? "").startsWith(CANCEL_TASK_REPORT)) {
        cancelled++;
      } else {
        const failureCode = task.result?.failureCode;
        const report = task.result?.report?.trim() ?? "";
        const firstReportLine = report.split(/\r?\n/, 1)[0] ?? "";
        failed.push({
          taskId: task.id,
          label: labelOfTask(task),
          ...(failureCode === "capability_missing"
            ? {
                capabilityMissing: {
                  action: task.spec.description.trim() || task.id,
                  reason: (firstReportLine || "执行路径缺少所需能力").slice(0, 180),
                },
              }
            : {}),
        });
      }
    }
  }
  const succeeded = succeededTasks.length;
  // 纯取消（无真失败、无成功、有取消）或无任务 → 不通知
  if (failed.length === 0 && succeeded === 0) return null;

  const batchId = batch.batchId;
  const failedList = failed.map((f) => `${f.label}（${f.taskId}）`).join("、");
  const capabilityActions = failed
    .filter((task) => task.capabilityMissing)
    .map((task) => `- ${task.capabilityMissing?.action}：${task.capabilityMissing?.reason}`);
  const capabilityFollowup = capabilityActions.length > 0
    ? `\n需要主 Agent 处理的动作（能力缺失，不可原规格重试）：\n${capabilityActions.join("\n")}`
    : "";
  if (Object.values(batch.tasks).some((task) => task.type === "main-agent")) {
    const content = `后台批量任务已结束：${succeeded} 项任务完成、${failed.length} 项失败、${cancelled} 项取消。` +
      (failed.length > 0 ? `\n需要处理：${failedList}。` : "") + capabilityFollowup + `（batch_id=${batchId}）`;
    return {
      batchId, status: batch.status === "failed" ? "failed" : "completed", succeeded, failed, cancelled, content,
      wakePrompt: `[系统] ${content}\n请先用 query_batch 核对各任务的状态和等待原因，再如实向用户汇报。`,
    };
  }
  let content: string;
  if (failed.length === 0 && cancelled === 0) {
    // 情形 1｜无失败无取消
    content = `后台批量任务已完成：${succeeded} 页全部生成成功。（batch_id=${batchId}）`;
  } else if (cancelled === 0) {
    // 情形 2｜有失败
    content =
      `后台批量任务已结束：${succeeded} 页成功、${failed.length} 页失败。\n` +
      `失败：${failedList}` + capabilityFollowup +
      (capabilityActions.length > 0 ? "" : `\n说「修复 ${failed[0].taskId}」可重试。`) +
      `（batch_id=${batchId}）`;
  } else {
    // 情形 3｜有取消（且有成功或失败）
    content = `后台批量任务已结束：${succeeded} 页成功、${failed.length} 页失败、${cancelled} 页已取消。`;
    if (failed.length > 0) {
      content += `\n失败：${failedList}` + capabilityFollowup +
        (capabilityActions.length > 0 ? "" : `\n说「修复 ${failed[0].taskId}」可重试。`);
    }
    content += `（batch_id=${batchId}）`;
  }
  const wakePrompt =
    `[系统] 后台批量任务 ${batchId} 已结束：${succeeded} 页成功、${failed.length} 页失败。\n` +
    (failed.length > 0 ? `失败页：${failedList}${capabilityFollowup}\n` : "") +
    `请先用 query_batch（batch_id=${batchId}）核对状态，然后向用户汇总结果，` +
    (capabilityActions.length > 0
      ? "并将能力缺失动作交由支持该能力的路径处理，不要按原规格重试。"
      : failed.length > 0
      ? `并询问是否修复失败页（用户说「修复 ${failed[0].taskId}」即可重试）。`
      : "。");
  return {
    batchId,
    status: batch.status === "failed" ? "failed" : "completed",
    succeeded,
    failed,
    cancelled,
    content,
    wakePrompt,
  };
}

export async function reportBatchTerminal(
  deps: BatchTerminalDeps,
  batchId: string,
): Promise<BatchTerminalOutcome> {
  return markerWriteLock.withWriteLock(terminalMarkerPath(deps.dataDir, deps.userId, batchId), () =>
    reportBatchTerminalLocked(deps, batchId));
}

async function reportBatchTerminalLocked(deps: BatchTerminalDeps, batchId: string): Promise<BatchTerminalOutcome> {
  const warn = deps.onWarn ?? logWarn;
  const taskService = deps.taskService ?? new TaskBatchService(deps.dataDir);
  const chatService = deps.chatService ?? new ChatService(deps.dataDir);

  // 1. 读盘（不信任任何传入的 status 参数）
  let batch: TaskBatch;
  try {
    batch = await taskService.readBatch(deps.userId, batchId);
  } catch {
    warn("batch-terminal-followup: 批次不存在，跳过回推", { userId: deps.userId, batchId });
    return "skipped-missing";
  }

  // 2. 终态判据（interrupted 不是终态，resume 会拾起继续跑）
  if (batch.status !== "completed" && batch.status !== "failed") {
    return "skipped-not-terminal";
  }

  // 3. 幂等 marker（只认终态 channel；S-N1b 的 milestones 不触发跳过）
  const marker = terminalMarkerPath(deps.dataDir, deps.userId, batchId);
  const prevMarker = await readMarker(marker);
  if (prevMarker?.channel) {
    return "skipped-already";
  }

  // 4. 摘要（纯取消/无任务 → null）
  const summary = buildBatchTerminalSummary(batch);
  if (!summary) {
    return "skipped-pure-cancel";
  }

  // 5. 会话存在性（不写 marker，允许后续补报）
  if (!batch.parentSessionId) {
    warn("batch-terminal-followup: 无会话可回推", { userId: deps.userId, batchId });
    return "skipped-no-session";
  }

  // 6. 唤醒分支（S-N2 注入；缺席即只回推）
  if (deps.wake && summary.failed.length > 0) {
    try {
      if (await deps.wake(summary)) {
        await writeMarker(marker, batchId, "wake", prevMarker?.milestones);
        return "woke";
      }
    } catch (err) {
      // fail-open：退化为回推
      warn("batch-terminal-followup: 唤醒失败，退化为回推", {
        userId: deps.userId,
        batchId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 7. 先写 marker 后 append（崩在中间 ⇒ 漏报一次，不重报；对齐 resume.ts:183 取舍）
  // 合并既有 milestones（S-N1b 可能先写了 planned/reviewing，不得覆盖）。
  try {
    await writeMarker(marker, batchId, "push", prevMarker?.milestones);
  } catch (err) {
    warn("batch-terminal-followup: marker 写入失败，跳过回推", {
      userId: deps.userId,
      batchId,
      err: err instanceof Error ? err.message : String(err),
    });
    return "failed";
  }
  try {
    await chatService.appendMessage(deps.userId, batch.parentSessionId, {
      role: "assistant",
      content: summary.content,
      ts: new Date().toISOString(),
    });
  } catch (err) {
    // append 失败则删 marker（漏报无凭证，允许后续重试补上）
    try {
      await fse.remove(marker);
    } catch {
      // 删 marker 失败也只记日志，不抛
    }
    warn("batch-terminal-followup: 回推 append 失败", {
      userId: deps.userId,
      batchId,
      err: err instanceof Error ? err.message : String(err),
    });
    return "failed";
  }
  return "reported";
}

async function writeMarker(
  markerPath: string,
  batchId: string,
  channel: string,
  milestones?: TerminalMarker["milestones"],
): Promise<void> {
  await fse.ensureDir(path.dirname(markerPath));
  const latest = await readMarker(markerPath);
  const mergedMilestones = latest?.milestones ?? milestones;
  const tmpPath = `${markerPath}.tmp`;
  await fse.writeJson(tmpPath, {
    ver: 1,
    batchId,
    channel,
    reportedAt: new Date().toISOString(),
    ...(mergedMilestones ? { milestones: mergedMilestones } : {}),
  });
  await atomicRename(tmpPath, markerPath);
}

/** S-N1b 里程碑写入（与上同文件，共用 deps/marker/文案工具，不另起文件）。 */
async function writeMilestones(
  markerPath: string,
  batchId: string,
  milestones: NonNullable<TerminalMarker["milestones"]>,
): Promise<void> {
  await fse.ensureDir(path.dirname(markerPath));
  const prev = await readMarker(markerPath);
  const merged: { planned?: string; reviewing?: string[] } = {
    ...(prev?.milestones?.planned ? { planned: prev.milestones.planned } : {}),
    ...(prev?.milestones?.reviewing ? { reviewing: [...prev.milestones.reviewing] } : {}),
    ...(milestones.planned ? { planned: milestones.planned } : {}),
    ...(milestones.reviewing ? { reviewing: [...milestones.reviewing] } : {}),
  };
  // reviewing 合并（去重），planned 直接覆盖为最新时间戳。
  if (prev?.milestones?.reviewing && milestones.reviewing) {
    merged.reviewing = [...new Set([...prev.milestones.reviewing, ...milestones.reviewing])];
  }
  const tmpPath = `${markerPath}.tmp`;
  await fse.writeJson(tmpPath, {
    ver: 1,
    batchId,
    ...(prev?.channel ? { channel: prev.channel, reportedAt: prev.reportedAt } : {}),
    milestones: merged,
  });
  await atomicRename(tmpPath, markerPath);
}

// ---------------------------------------------------------------------------
// S-N1b 通道 C：里程碑消息（规划 / 每轮审核各一条独立结构化摘要，不含 planner 原话）
// ---------------------------------------------------------------------------

export type BatchMilestoneKind = "planned" | "reviewing";

export type MilestoneOutcome =
  | "reported"
  | "skipped-duplicate"
  | "skipped-no-session"
  | "skipped-missing"
  | "skipped-no-tasks"
  | "failed";

/** M1 planned 文案（§2.4.3）：任务清单 N 行。planning 失败的批次走 failed，不到这里。 */
function buildPlannedContent(batch: TaskBatch): string | null {
  const root = batch.tasks[batch.rootTaskId];
  const topIds = root?.childIds ?? [];
  if (topIds.length === 0) return null;
  const lines = topIds.map((taskId, i) => {
    const task = batch.tasks[taskId];
    const label = task ? labelOfTask(task) : taskId;
    return `${i + 1}. ${label}（${taskId}）`;
  });
  return (
    `📋 批量任务已规划：共 ${topIds.length} 个子任务，正在后台执行\n` +
    lines.join("\n") +
    `\n完成后我会再向你汇报。（batch_id=${batch.batchId}）`
  );
}

/** M2 reviewing 文案（§2.4.3）：当时树快照（状态分组 + review 型子任务单列）。 */
function buildReviewingContent(batch: TaskBatch, round: number): string {
  const nonRoot = Object.values(batch.tasks).filter((t) => t.id !== batch.rootTaskId);
  const passed = nonRoot.filter((t) => t.status === "completed");
  const failed = nonRoot.filter(
    (t) => t.status === "failed" && !(t.result?.report ?? "").startsWith(CANCEL_TASK_REPORT),
  );
  // P2：request_review 派出的新审核任务是 generic(review-v2)，同样单列。
  const reviews = nonRoot.filter(
    (t) => t.type === "review" ||
      (t.type === "generic" && (t.spec.inputs.constraints as Record<string, unknown> | undefined)?.skill === "review-v2"),
  );
  const roundSuffix = round > 1 ? `第 ${round} 轮` : "";
  const unit = nonRoot.some((task) => task.type === "main-agent") ? "项任务" : "页";
  const parts = [
    `🔍 批量任务审核中${roundSuffix}：${passed.length} ${unit}通过、${failed.length} ${unit}需重做`,
  ];
  if (passed.length > 0) {
    parts.push(`✅ 通过：${passed.map((t) => t.id).join("、")}`);
  }
  for (const t of failed) {
    parts.push(`🔁 需重做：${labelOfTask(t)}（${t.id}）：${firstReportLine(t)}`);
  }
  for (const t of reviews) {
    const conclusion = t.result ? firstReportLine(t) : "进行中";
    parts.push(`🔎 深度审查：${t.id} → ${conclusion}`);
  }
  parts.push(`（batch_id=${batch.batchId}）`);
  return parts.join("\n");
}

/**
 * 里程碑消息落盘（orchestrator 挂点经 `onMilestone` 触发，见 orchestrator.ts）。
 * planned 记时间戳（at-most-once）；reviewing 记内容 sha256（内容去重阀）。
 * 里程碑与终态共用 marker 文件（terminal 部分只认 channel 字段，互不干扰）。
 */
export async function reportBatchMilestone(
  deps: BatchTerminalDeps,
  batchId: string,
  milestone: BatchMilestoneKind,
): Promise<MilestoneOutcome> {
  return markerWriteLock.withWriteLock(terminalMarkerPath(deps.dataDir, deps.userId, batchId), () =>
    reportBatchMilestoneLocked(deps, batchId, milestone));
}

async function reportBatchMilestoneLocked(deps: BatchTerminalDeps, batchId: string, milestone: BatchMilestoneKind): Promise<MilestoneOutcome> {
  const warn = deps.onWarn ?? logWarn;
  const taskService = deps.taskService ?? new TaskBatchService(deps.dataDir);
  const chatService = deps.chatService ?? new ChatService(deps.dataDir);

  let batch: TaskBatch;
  try {
    batch = await taskService.readBatch(deps.userId, batchId);
  } catch {
    warn("batch-terminal-followup: 里程碑批次不存在，跳过", { userId: deps.userId, batchId, milestone });
    return "skipped-missing";
  }
  if (!batch.parentSessionId) {
    warn("batch-terminal-followup: 里程碑无会话可上报", { userId: deps.userId, batchId, milestone });
    return "skipped-no-session";
  }

  const marker = terminalMarkerPath(deps.dataDir, deps.userId, batchId);
  const prev = await readMarker(marker);

  let content: string;
  let milestonesPatch: NonNullable<TerminalMarker["milestones"]>;
  if (milestone === "planned") {
    if (prev?.milestones?.planned) return "skipped-duplicate";
    const planned = buildPlannedContent(batch);
    if (!planned) return "skipped-no-tasks";
    content = planned;
    milestonesPatch = { planned: new Date().toISOString() };
  } else {
    const round = (prev?.milestones?.reviewing?.length ?? 0) + 1;
    content = buildReviewingContent(batch, round);
    // 去重阀看"快照本身"（不含轮次后缀）：同快照换轮次后缀不算变化。
    const canonical = buildReviewingContent(batch, 1);
    const hash = createHash("sha256").update(canonical, "utf8").digest("hex");
    if (prev?.milestones?.reviewing?.includes(hash)) return "skipped-duplicate";
    milestonesPatch = { reviewing: [hash] };
  }

  try {
    await chatService.appendMessage(deps.userId, batch.parentSessionId, {
      role: "assistant",
      content,
      ts: new Date().toISOString(),
    });
  } catch (err) {
    warn("batch-terminal-followup: 里程碑 append 失败", {
      userId: deps.userId,
      batchId,
      milestone,
      err: err instanceof Error ? err.message : String(err),
    });
    return "failed";
  }
  // append 成功后再记 marker（崩在中间 ⇒ 下次补发一条，不静默丢失）。
  try {
    await writeMilestones(marker, batchId, milestonesPatch);
  } catch (err) {
    warn("batch-terminal-followup: 里程碑 marker 写入失败", {
      userId: deps.userId,
      batchId,
      milestone,
      err: err instanceof Error ? err.message : String(err),
    });
  }
  return "reported";
}
