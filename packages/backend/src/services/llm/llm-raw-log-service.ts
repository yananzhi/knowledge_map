import fse from "fs-extra";
import path from "node:path";
import { logWarn } from "../logger.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CallType =
  | "MAIN_CHAT"
  | "TITLE_GENERATION"
  | "GUIDANCE_GENERATION"
  | "QUIZ_EVALUATION"
  | "INTRO_PLANNING"
  | "RETRY_WITHOUT_TOOLS"
  | "NO_OP_RETRY"
  | "SUBAGENT_REVIEW"
  | "SUBAGENT_EXPLORE"
  | "SUBAGENT_PAGE_GEN"
  | "SUBAGENT_ANIMATION_GEN"
  | "SUBAGENT_GENERIC";

export interface LlmRawLogRequest {
  protocol: string;
  model: string;
  baseUrl: string;
  systemPrompt?: string;
  messages: Array<{ role: string; content: string }>;
  tools?: string[];
  maxOutputTokens?: number;
  maxSteps?: number;
}

/** Per-step timing breakdown for multi-step sub-agent LLM calls.
 *  - connectMs: time from step start to first LLM delta (first-byte / TTFT latency)
 *  - recvMs: time from first delta to end of LLM output (stream receive time)
 *  - llmMs ≈ connectMs + recvMs (total LLM time for this step)
 *  - toolMs: time the sub-agent's own tools executed within this step */
export interface LlmRawLogPerStepTiming {
  step: number;
  llmMs: number;
  toolMs: number;
  connectMs?: number;
  recvMs?: number;
  /** P3: 本步工具结果字符总数（缺席=老版本 runner 写的）。 */
  toolResultChars?: number;
}

export interface LlmRawLogResponse {
  finishReason: string;
  text: string;
  toolCalls: Array<{ toolName: string; toolCallId: string; input: unknown }>;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    totalTokens?: number;
  };
  durationMs: number;
  /** Per-step timing for multi-step sub-agent calls (e.g. review_page).
   *  Absent for single-call LLM invocations. */
  perStepTiming?: LlmRawLogPerStepTiming[];
}

export interface LlmRawLogRecord {
  traceId: string;
  sessionId: string;
  callType: CallType;
  request: LlmRawLogRequest;
  response: LlmRawLogResponse;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SEPARATOR_THICK = "═".repeat(79);
const SEPARATOR_THIN = "─".repeat(79);
const TITLE_MAX_LENGTH = 50;

// ---------------------------------------------------------------------------
// LlmRawLogService
// ---------------------------------------------------------------------------

export class LlmRawLogService {
  private dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  private logsDir(userId: string): string {
    return path.join(this.dataDir, userId, "llm-raw-logs");
  }

  /**
   * Generate file name: sessionId[-title].log
   * Title is slugified and truncated to TITLE_MAX_LENGTH.
   */
  makeFileName(sessionId: string, title?: string | null): string {
    if (!title) return `${sessionId}.log`;
    const slug = slugify(title);
    if (!slug) return `${sessionId}.log`;
    return `${sessionId}-${slug}.log`;
  }

  /**
   * Append a raw log record to the session's log file.
   */
  async appendLog(
    userId: string,
    sessionId: string,
    title: string | null | undefined,
    record: LlmRawLogRecord,
  ): Promise<void> {
    try {
      const dir = this.logsDir(userId);
      await fse.ensureDir(dir);
      const fileName = this.makeFileName(sessionId, title);
      const filePath = path.join(dir, fileName);
      const content = formatRecord(record);
      await fse.appendFile(filePath, content, "utf-8");
    } catch (err) {
      logWarn("llm-raw-log-service: appendLog failed", {
        userId,
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Rename the log file when session title changes.
   */
  async renameLogFile(
    userId: string,
    sessionId: string,
    oldTitle: string | null | undefined,
    newTitle: string | null | undefined,
  ): Promise<void> {
    try {
      const dir = this.logsDir(userId);
      const oldFileName = this.makeFileName(sessionId, oldTitle);
      const newFileName = this.makeFileName(sessionId, newTitle);

      if (oldFileName === newFileName) return;

      const oldPath = path.join(dir, oldFileName);
      const newPath = path.join(dir, newFileName);

      const exists = await fse.pathExists(oldPath);
      if (!exists) return;

      await fse.move(oldPath, newPath, { overwrite: true });
    } catch (err) {
      logWarn("llm-raw-log-service: renameLogFile failed", {
        userId,
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Delete the log file when session is deleted.
   */
  async deleteLogFile(
    userId: string,
    sessionId: string,
    title: string | null | undefined,
  ): Promise<void> {
    try {
      const dir = this.logsDir(userId);
      const fileName = this.makeFileName(sessionId, title);
      const filePath = path.join(dir, fileName);
      await fse.remove(filePath);
    } catch (err) {
      logWarn("llm-raw-log-service: deleteLogFile failed", {
        userId,
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Slugify — make title safe for file name
// ---------------------------------------------------------------------------

export function slugify(title: string): string {
  return title
    .replace(/[\/\\:*?"<>|\r\n\t]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, TITLE_MAX_LENGTH);
}

// ---------------------------------------------------------------------------
// Format record as human-readable text
// ---------------------------------------------------------------------------

export function formatRecord(record: LlmRawLogRecord): string {
  const lines: string[] = [];

  // Timestamp
  const now = new Date();
  const ts = formatTimestamp(now);

  // Block header
  lines.push(SEPARATOR_THICK);
  lines.push(`[${ts}] ${record.callType} | trace: ${record.traceId}`);
  lines.push(SEPARATOR_THICK);
  lines.push("");

  // Request section
  lines.push("▶ REQUEST");
  lines.push(`  Protocol: ${record.request.protocol}`);
  lines.push(`  Model: ${record.request.model}`);
  lines.push(`  Base URL: ${maskBaseUrl(record.request.baseUrl)}`);
  if (record.request.maxOutputTokens !== undefined) {
    lines.push(`  Max Tokens: ${record.request.maxOutputTokens}`);
  }
  if (record.request.maxSteps !== undefined) {
    lines.push(`  Max Steps: ${record.request.maxSteps}`);
  }
  if (record.request.tools && record.request.tools.length > 0) {
    lines.push(`  Tools: ${record.request.tools.join(", ")}`);
  }
  lines.push("");

  // System prompt
  if (record.request.systemPrompt) {
    const sp = record.request.systemPrompt;
    lines.push(`▶ SYSTEM PROMPT (${sp.length} chars)`);
    lines.push(SEPARATOR_THIN);
    lines.push(truncateText(sp));
    lines.push("");
  }

  // Messages
  if (record.request.messages.length > 0) {
    lines.push(`▶ MESSAGES (${record.request.messages.length} messages)`);
    lines.push(SEPARATOR_THIN);
    for (const msg of record.request.messages) {
      const role = msg.role.toUpperCase();
      lines.push(`[${role}] ${truncateText(msg.content)}`);
      lines.push("");
    }
  }

  // Response section
  lines.push(`▶ RESPONSE (finish_reason: ${record.response.finishReason}, duration: ${record.response.durationMs}ms)`);
  lines.push(SEPARATOR_THIN);

  if (record.response.text) {
    lines.push("[TEXT]");
    lines.push(truncateText(record.response.text));
    lines.push("");
  }

  if (record.response.toolCalls.length > 0) {
    lines.push(`[TOOL CALLS] (${record.response.toolCalls.length} calls)`);
    for (let i = 0; i < record.response.toolCalls.length; i++) {
      const tc = record.response.toolCalls[i];
      lines.push(`  ${i + 1}. ${tc.toolName} (${tc.toolCallId})`);
      if (tc.input !== undefined && tc.input !== null) {
        const inputStr = typeof tc.input === "string"
          ? tc.input
          : JSON.stringify(tc.input, null, 2);
        for (const line of inputStr.split("\n")) {
          lines.push(`     ${line}`);
        }
      }
    }
    lines.push("");
  }

  // Usage
  if (record.response.usage) {
    const u = record.response.usage;
    lines.push("[USAGE]");
    if (u.inputTokens !== undefined) {
      lines.push(`  Input: ${u.inputTokens} tokens`);
    }
    if (u.outputTokens !== undefined) {
      const parts: string[] = [`${u.outputTokens} tokens`];
      if (u.reasoningTokens !== undefined) {
        parts.push(`reasoning: ${u.reasoningTokens}`);
      }
      lines.push(`  Output: ${parts.join(", ")}`);
    }
    if (u.totalTokens !== undefined) {
      lines.push(`  Total: ${u.totalTokens} tokens`);
    }
  }

  // Per-step timing (sub-agent multi-step calls only)
  if (record.response.perStepTiming && record.response.perStepTiming.length > 0) {
    lines.push("");
    lines.push(`[PER-STEP TIMING] (${record.response.perStepTiming.length} steps)`);
    lines.push("  step | connect_ms | recv_ms |   llm_ms | tool_ms | tool_chars");
    lines.push("  -----+------------+---------+---------+--------+-----------");
    for (const s of record.response.perStepTiming) {
      const connect = s.connectMs ?? 0;
      const recv = s.recvMs ?? 0;
      lines.push(
        `  ${String(s.step).padStart(4)} | ${String(connect).padStart(10)} | ${String(recv).padStart(7)} | ${String(s.llmMs).padStart(7)} | ${String(s.toolMs).padStart(6)} | ${String(s.toolResultChars ?? 0).padStart(10)}`,
      );
    }
  }

  lines.push("");
  lines.push("");

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatTimestamp(date: Date): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/** Keep full text — raw logs must be complete for debugging/auditing */
function truncateText(text: string, _maxLen?: number): string {
  return text;
}

/** Mask base URL: keep protocol + domain, strip any path that might contain sensitive info */
function maskBaseUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return url;
  }
}
