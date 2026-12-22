/**
 * html-observation.ts — 主 Agent HTML 链路的轻量先读后写门（P0-1）。
 *
 * 思想抄 Harness `fs-observation-policy`（读时记版本、写时 CAS），形态收敛到本工程：
 * - 只管主 Agent `search_html/read_html_range/explore_html/get_node(include_html)` →
 *   `edit_html/insert_html` 同一展示页；子 Agent 沿用"每次从盘读最新"，不设门。
 * - key 粒度是展示页（userId/nodeId/file），hash 只对 body（与 edit 比对的单位一致，
 *   head 字面量污染见 quiz-guard.ts:98-107）。
 * - 本模块是纯逻辑 + 薄存储（可单测）：turn 级 / 进程级两层由调用方组装，
 *   存放在 `ToolContext` 之外（per-run 会失忆，见分析文档 §4）。
 *
 * 判定语义（fail-closed，但只拦模型可自救的两类）：
 * - 无记录 → FS_NOT_OBSERVED（先 search_html/read_html_range 定位再编 old_string）
 * - hash 不一致 → FS_STALE_VERSION（盘上已变，重读后再编）
 * - 一致 → 放行；写盘后调用方用新 body 调 observe 刷新（自写不算过期）
 *
 * 多实例部署下进程层退化为"尽力而为"（漏拦不误拦）；误拦回滚开关 = 缺记录时
 * fail-open（一行，见 HtmlObservationGateOpts.lenientNoRecord）。
 */

import { createHash } from "node:crypto";
import { isDomainConcurrencyEnabled } from "../services/concurrency/mode.js";

/** 展示页文件完整字节的语义摘要（design §3.2 v1f：稳定 SHA-256，覆盖 head+body）。
 *  函数名 bodyHash 保留以兼容调用方与单测；工具层传入的是完整文件内容。 */
export function bodyHash(body: string): string {
  return createHash("sha256").update(body, "utf-8").digest("hex");
}

/** 展示页粒度 key。filename 须是归一后的展示页文件名（含 .html）。 */
export function makeObservationKey(userId: string, nodeId: string, file: string): string {
  return `${userId}␟${nodeId}␟${file}`;
}

/** 读盘 stat 快照（mtime/size 只是廉价过滤，最终以 bodyHash 为准）。 */
export interface FileStatSnapshot {
  readonly mtimeMs: number;
  readonly size: number;
}

/** 一条观察记录。 */
export interface ObservationRecord {
  readonly bodyHash: string;
  readonly mtimeMs: number;
  readonly size: number;
  /** epoch ms（debug 落盘与 LRU 用）。 */
  readonly updatedAt: number;
}

export type ObservationCode = "FS_NOT_OBSERVED" | "FS_STALE_VERSION";

export type RequireFreshResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: ObservationCode; readonly remedy: string };

const REMEDY_NOT_OBSERVED =
  "请先用 search_html 或 read_html_range 定位该页代码、确认 body 行号后再编 old_string（未先读不得编辑）。";
const REMEDY_STALE =
  "盘上内容已变（可能被另一轮编辑/用户直写/自检修复改过），请用 search_html/read_html_range 重读后再编 old_string。";

/**
 * 单层观察存储（纯内存 Map）。turn 级与进程级各持一个实例，
 * 两层组装逻辑在调用方（html-tools.ts），本类只做单层判定。
 */
export class HtmlObservationStore {
  private readonly records = new Map<string, ObservationRecord>();

  get size(): number {
    return this.records.size;
  }

  get(key: string): ObservationRecord | undefined {
    return this.records.get(key);
  }

  observe(key: string, body: string, stat: FileStatSnapshot): void {
    this.records.set(key, {
      bodyHash: bodyHash(body),
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      updatedAt: Date.now(),
    });
  }

  requireFresh(key: string, bodyNow: string, _statNow: FileStatSnapshot): RequireFreshResult {
    const prior = this.records.get(key);
    if (!prior) {
      return { ok: false, code: "FS_NOT_OBSERVED", remedy: REMEDY_NOT_OBSERVED };
    }
    // 最终以 bodyHash 为准（mtime/size 只是调用方可选的廉价前置过滤，
    // 此处不做短路：touch 伪装 mtime 时 hash 仍能兜底）。
    if (prior.bodyHash !== bodyHash(bodyNow)) {
      return { ok: false, code: "FS_STALE_VERSION", remedy: REMEDY_STALE };
    }
    return { ok: true };
  }

  forget(key: string): void {
    this.records.delete(key);
  }

  clear(): void {
    this.records.clear();
  }
}

/**
 * 两层门装配（turn 级优先 + 进程兜底）。调用方持有方式：
 * - turn 级：`AgentFlowInput` 透传（与 skillTurnShared 同模式，run 间递归复用，
 *   turn 结束由 onTurnLifecycle end 释放）；
 * - 进程级：模块单例（key 含 userId，多用户不串；LRU 上限防膨胀）。
 *
 * 查：turn 层有记录 → 按 turn 层判；turn 层无但进程层有 → 按进程层判（尽力而为）；
 * 都无 → NOT_OBSERVED（strict）或放行（lenientNoRecord，仅回滚开关用）。
 * 写：双写（turn 层 + 进程层同时刷新）。
 */
export interface HtmlObservationGateOpts {
  /** 缺记录时放行（仅误拦回滚用；缺省 false = strict 拒绝）。 */
  readonly lenientNoRecord?: boolean;
}

export class HtmlObservationGate {
  /** 进程级兜底（单例，见底部导出）。 */
  static readonly processStore = new HtmlObservationStore();

  private readonly turnStore: HtmlObservationStore | undefined;
  private readonly lenientNoRecord: boolean;

  constructor(turnStore: HtmlObservationStore | undefined, opts?: HtmlObservationGateOpts) {
    this.turnStore = turnStore;
    this.lenientNoRecord = opts?.lenientNoRecord ?? false;
  }

  observe(key: string, body: string, stat: FileStatSnapshot): void {
    this.turnStore?.observe(key, body, stat);
    // Domain mode: observations are strictly per-turn; never publish to the
    // process-wide fallback (a child agent must not borrow another turn's read).
    if (!isDomainConcurrencyEnabled()) {
      HtmlObservationGate.processStore.observe(key, body, stat);
    }
  }

  /** edit/insert 执行前调用。bodyNow/statNow 取执行时刻盘上最新。 */
  requireFresh(key: string, bodyNow: string, statNow: FileStatSnapshot): RequireFreshResult {
    const turnHit = this.turnStore?.get(key);
    if (turnHit) {
      return this.turnStore!.requireFresh(key, bodyNow, statNow);
    }
    if (isDomainConcurrencyEnabled()) {
      if (this.lenientNoRecord) return { ok: true };
      return { ok: false, code: "FS_NOT_OBSERVED", remedy: REMEDY_NOT_OBSERVED };
    }
    const procHit = HtmlObservationGate.processStore.get(key);
    if (procHit) {
      return HtmlObservationGate.processStore.requireFresh(key, bodyNow, statNow);
    }
    if (this.lenientNoRecord) return { ok: true };
    return { ok: false, code: "FS_NOT_OBSERVED", remedy: REMEDY_NOT_OBSERVED };
  }
}
