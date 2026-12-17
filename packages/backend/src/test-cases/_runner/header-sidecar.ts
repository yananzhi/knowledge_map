/**
 * P1-5：header sidecar（关键一跃）。
 *
 * 背景（见 plan/tmp/2026-09-21-llm-record-replay-reform.md §1.2/P1-5）：
 * 旧整文件 `prompt_hash` 把 system 全文 + 工具 schemas + guard/LB 全绑在一起，
 * 改一句 prompt 文案就判死整份录制。拆开后——
 *   - `header_hash`（工具名集合 + inputSchema 结构）：回放判定只看它。
 *     工具结构真变（加参/改 schema）→ 判死 → 走 record；纯文案改动 → 回放照跑。
 *   - `prompt_text_hash`（system 全文）：只做可观测 + refresh 更新，不参与回放判定。
 *   - sidecar 文件（`system-prompt.expected.md` + `tool-schemas.expected.json`）：
 *     回放后精确比对，不一致即红（有意脆弱，但作用域只限 sidecar diff，
 *     人审后 refresh 一键更新）。
 *
 * 本文件只放纯函数 + sidecar I/O（keyless 可测）；装配（createAgentTools 等）
 * 仍在 run-case.ts 的 computeCurrentHeader 里（与生产同源）。
 */
import crypto from "node:crypto";
import fse from "fs-extra";
import path from "node:path";

export const SYSTEM_PROMPT_SIDECAR = "system-prompt.expected.md";
export const TOOL_SCHEMAS_SIDECAR = "tool-schemas.expected.json";

/** sidecar 里的单工具条目（按名排序后序列化，保证字节稳定）。 */
export interface ToolSchemaEntry {
  name: string;
  description: string;
  inputSchema: unknown;
}

export interface CurrentHeaderPayload {
  systemPrompt: string;
  toolSchemas: ToolSchemaEntry[];
}

/** header_hash：工具名集合 + inputSchema 结构。description/系统文本不进（文案随便改）。 */
export function computeHeaderHash(
  tools: Record<string, { inputSchema?: unknown }>,
): string {
  const toolData = Object.keys(tools).sort().map((name) => ({
    name,
    schema: tools[name]?.inputSchema ?? null,
  }));
  return "sha256:" + crypto.createHash("sha256").update(JSON.stringify(toolData)).digest("hex");
}

/** prompt_text_hash：system 全文。只做可观测 + refresh 更新，不参与回放判定。 */
export function computePromptTextHash(systemPrompt: string): string {
  return "sha256:" + crypto.createHash("sha256").update(systemPrompt, "utf-8").digest("hex");
}

/** 从同一份工具表导出 sidecar 用的 schema 数组（按名排序，description 缺失按 ""）。 */
export function buildToolSchemaSidecar(
  tools: Record<string, { description?: string; inputSchema?: unknown }>,
): ToolSchemaEntry[] {
  return Object.keys(tools).sort().map((name) => ({
    name,
    description: tools[name]?.description ?? "",
    inputSchema: tools[name]?.inputSchema ?? null,
  }));
}

export interface HeaderDrift {
  file: string;
  summary: string;
}

export interface HeaderVerifyResult {
  /** false = 该用例尚无 sidecar（渐进 rollout：调用方跳过校验，不算红）。 */
  verified: boolean;
  drifts: HeaderDrift[];
}

/** JSON diff 摘要：只列顶层变化的工具名（新增/删除/变更），截断防刷屏。 */
function diffToolSchemas(expected: ToolSchemaEntry[], actual: ToolSchemaEntry[]): string[] {
  const lines: string[] = [];
  const expMap = new Map(expected.map((e) => [e.name, e]));
  const actMap = new Map(actual.map((e) => [e.name, e]));
  for (const name of actMap.keys()) {
    if (!expMap.has(name)) lines.push(`+tool ${name}（新增）`);
  }
  for (const name of expMap.keys()) {
    if (!actMap.has(name)) lines.push(`-tool ${name}（删除）`);
  }
  for (const [name, act] of actMap) {
    const exp = expMap.get(name);
    if (!exp) continue;
    if (JSON.stringify(exp) !== JSON.stringify(act)) lines.push(`~tool ${name}（description/schema 变化）`);
  }
  return lines.slice(0, 20);
}

/** 文本 diff 摘要：首个不同行附近（±2 行）+ 总行数对比，截断防刷屏。 */
function diffTextLines(expected: string, actual: string): string[] {
  const expLines = expected.split("\n");
  const actLines = actual.split("\n");
  const lines: string[] = [`行数 ${expLines.length} → ${actLines.length}`];
  const n = Math.min(expLines.length, actLines.length);
  for (let i = 0; i < n; i++) {
    if (expLines[i] !== actLines[i]) {
      lines.push(`首个差异 L${i + 1}：`);
      for (let j = Math.max(0, i - 2); j <= Math.min(n - 1, i + 2); j++) {
        const mark = j === i ? ">" : " ";
        lines.push(`${mark} L${j + 1} 期望: ${(expLines[j] ?? "").slice(0, 120)}`);
        lines.push(`${mark} L${j + 1} 实际: ${(actLines[j] ?? "").slice(0, 120)}`);
      }
      break;
    }
  }
  if (lines.length === 1 && expLines.length !== actLines.length) {
    lines.push("（仅行数不同，公共前缀一致）");
  }
  return lines;
}

/**
 * 回放后校验：当前 header 与 case 目录 sidecar 精确比对。
 * sidecar 缺失（非试点用例）→ { verified: false }，调用方跳过（老行为不变）。
 */
export async function verifyHeaderSidecars(
  caseDir: string,
  current: CurrentHeaderPayload,
): Promise<HeaderVerifyResult> {
  const sysPath = path.join(caseDir, SYSTEM_PROMPT_SIDECAR);
  const schemaPath = path.join(caseDir, TOOL_SCHEMAS_SIDECAR);
  if (!(await fse.pathExists(sysPath)) || !(await fse.pathExists(schemaPath))) {
    return { verified: false, drifts: [] };
  }
  const drifts: HeaderDrift[] = [];
  const expectedSys = await fse.readFile(sysPath, "utf-8");
  if (expectedSys !== current.systemPrompt) {
    drifts.push({
      file: SYSTEM_PROMPT_SIDECAR,
      summary: diffTextLines(expectedSys, current.systemPrompt).join("\n"),
    });
  }
  try {
    const expectedSchemas = (await fse.readJson(schemaPath)) as ToolSchemaEntry[];
    const schemaDiffs = diffToolSchemas(expectedSchemas, current.toolSchemas);
    if (schemaDiffs.length > 0) {
      drifts.push({ file: TOOL_SCHEMAS_SIDECAR, summary: schemaDiffs.join("\n") });
    }
  } catch (err) {
    drifts.push({
      file: TOOL_SCHEMAS_SIDECAR,
      summary: `sidecar 解析失败: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { verified: true, drifts };
}

/** 导出当前 header 为 sidecar 文件（record/refresh 写盘时调用）。 */
export async function exportHeaderSidecars(
  caseDir: string,
  current: CurrentHeaderPayload,
): Promise<void> {
  await fse.writeFile(path.join(caseDir, SYSTEM_PROMPT_SIDECAR), current.systemPrompt, "utf-8");
  await fse.writeJson(path.join(caseDir, TOOL_SCHEMAS_SIDECAR), current.toolSchemas, { spaces: 2 });
}

/** sidecar 不一致时的 fail-loud 错误（回放后抛，用例直接红，逼人审 diff）。 */
export class HeaderDriftError extends Error {
  readonly drifts: HeaderDrift[];
  constructor(caseId: string, drifts: HeaderDrift[]) {
    super(
      `Header drift in case "${caseId}": prompt/工具与 sidecar 不一致（${drifts.map((d) => d.file).join(", ")}）。` +
      `先人审 diff：若只是预期的文案改动，跑 test:real:refresh 更新 sidecar；若是工具结构变化，重录。\n` +
      drifts.map((d) => `--- ${d.file} ---\n${d.summary}`).join("\n"),
    );
    this.name = "HeaderDriftError";
    this.drifts = drifts;
  }
}
