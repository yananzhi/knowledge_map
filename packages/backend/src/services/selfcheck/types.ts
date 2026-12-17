/**
 * selfcheck/types.ts — 第一层纯代码自检契约（L0 探针 → L2 结果模型）。
 *
 * 修订契约（用户拍板）：
 *  - `fix` 可选：无修复工具的项直接省略 `fix`，此时 `detail` 就是交付物，
 *    必须 human-readable（定位到文件/字段/条目，含对照值与下一步）。
 *  - 有工具的项走强契约：`toolHint.tool` 必须是在册工具名，`args` 必须是
 *    该工具 inputSchema 可通过的完整参数（存在性校验在 L3 装配时做，
 *    注册时只做结构校验 + example 单测覆盖）。
 *  - 零免确认：所有修盘动作一律确认 + 修前 Git 快照（见 registry 的
 *    RepairDescriptor 约束），本文件只定数据形状，不定执行。
 */

export type SelfcheckLevel = "info" | "warn" | "error";

/** 三分法：A 确定性可修 / B 需 LLM 判断 / C 手册处理。 */
export type Fixability = "A" | "B" | "C";

export interface ProbeContext {
  readonly dataDir: string;
  readonly userId: string;
}

/** 机器可执行的修复指针：LLM 不拼参数，只选 finding。 */
export interface SelfcheckToolHint {
  /** 在册工具名（如 "archive_page"）。存在性在 L3 装配时校验。 */
  readonly tool: string;
  /** 该工具 inputSchema 可通过的完整参数。 */
  readonly args: Record<string, unknown>;
  readonly dryRunRoute?: string;
}

export interface SelfcheckRecheck {
  /** 复检用探针 id（如 "A4"）。 */
  readonly probe: string;
  /** 人可读的复检期望（如 "该节点差值为 0"）。 */
  readonly expect: string;
}

export interface SelfcheckFix {
  readonly fixability: Fixability;
  /** 有则走强契约；无则必须有 manualGuide（走可读性契约）。 */
  readonly toolHint?: SelfcheckToolHint;
  /** 无 toolHint 时必填：人看得懂的手册步骤。 */
  readonly manualGuide?: string;
  readonly recheck: SelfcheckRecheck;
}

export interface SelfcheckEvidence {
  readonly nodeId?: string;
  /** 证据指针：不贴全文，只给定位（文件/路由/trace）。 */
  readonly diskFile?: string;
  readonly route?: string;
  readonly extra?: Record<string, unknown>;
}

export interface SelfcheckFinding {
  readonly checkId: string;
  readonly level: SelfcheckLevel;
  readonly title: string;
  /** 无 fix 时这就是交付物：必须 human-readable。 */
  readonly detail: string;
  readonly evidence: SelfcheckEvidence;
  readonly fix?: SelfcheckFix;
}

/** L0 探针：纯读，禁写盘/禁调 LLM。 */
export interface SelfcheckProbe {
  readonly id: string;
  readonly category: string;
  readonly level: SelfcheckLevel;
  readonly title: string;
  readonly readOnly: true;
  run(ctx: ProbeContext): Promise<SelfcheckFinding[]>;
}

export interface SelfcheckEnv {
  readonly dataDir: string;
  readonly userId: string;
  readonly ranAt: string;
}

export interface SelfcheckSummary {
  readonly total: number;
  readonly byLevel: Record<SelfcheckLevel, number>;
  readonly withToolHint: number;
  readonly withoutFix: number;
}

export interface SelfcheckReport {
  readonly version: 1;
  readonly env: SelfcheckEnv;
  readonly summary: SelfcheckSummary;
  readonly findings: readonly SelfcheckFinding[];
}
