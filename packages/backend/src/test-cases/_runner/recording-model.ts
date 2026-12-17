import crypto from "node:crypto";
import fse from "fs-extra";
import path from "node:path";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { createModel, type LLMConfig } from "../../services/llm/llm.js";
import { createMockModel, type MockLLMResponse, type MockToolCall, type MockToolCallTransform } from "../../agents/mock-llm.js";
import { getActiveLlmProfile } from "./llm-profile.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RealMode =
  | "force-real"
  | "force-real-and-record"
  | "mixed-cache-test"
  | "only-cached"
  /**
   * P0-3：keyless refresh。回放**不看** prompt_hash（只要求该 step 有录制），
   * 断言全过后把 prompt_hash 更新为现算值——改 prompt 文案后无需打真机重录。
   * 只写 hash（steps 原样保留），不产生任何 LLM 出站。
   */
  | "refresh";

/** Tool execution result captured per tool call within a round */
export interface ToolResultRecording {
  toolName: string;
  args: Record<string, unknown>;
  accepted: boolean;
  result: "success" | "error" | "rejected";
  rejection_reason?: string;
}

/** A single round = one LLM doStream/doGenerate call + the tool results it produced */
export interface RoundRecording {
  response: MockLLMResponse;
  toolResults?: ToolResultRecording[];
}

/** Per-step recording: user input + all rounds of LLM↔tools interaction */
export interface StepRecording {
  user_message: string;
  selected_node_id: string | null;
  rounds: RoundRecording[];
}

export interface RecordedResponses {
  version: 2;
  recorded_at: string;
  llm_model: string;
  prompt_hash: string;
  /**
   * P1-5：header_hash（工具名集合 + inputSchema 结构）与 prompt_text_hash（system 全文）。
   * 回放判定只看 header_hash；老录制缺这两个字段时回退到整 prompt_hash 比对（渐进 rollout）。
   * version 保持 2（可选字段，读写双向兼容）。
   */
  header_hash?: string;
  prompt_text_hash?: string;
  steps: StepRecording[];
  /** Independent real-model channels used by start_batch's background execution. */
  background_steps?: BackgroundStepRecording[];
}

export interface BackgroundStepRecording {
  planner: RoundRecording[];
  subAgent: RoundRecording[];
  mainAgent: RoundRecording[];
  /** Task-scoped transcripts keep concurrent workers from consuming each other's turns. */
  subAgentByTask?: Record<string, RoundRecording[]>;
  mainAgentByTask?: Record<string, RoundRecording[]>;
}

export class SkipCaseError extends Error {
  constructor(caseId: string) {
    super(`Skipped: no recording for case "${caseId}" (only-cached mode)`);
    this.name = "SkipCaseError";
  }
}

/**
 * P0-1/P0-3：写盘许可门。`mixed-cache-test` 回到只读 replay 语义——失配时仍打真机
 * 验证行为，但 rounds 丢弃、录制不动；写盘只属于显式 `force-real-and-record`（新录）
 * 与 `refresh`（只更新 hash）。`force-real` 无 recorder，天然不写盘。
 */
export interface PersistDecision {
  realMode: RealMode;
  /** 本轮由 recorder 新捕获的 step 数（仅 record 模式 > 0）。 */
  recordedSteps: number;
  /** 既有录制文件里可复用的 step 数（refresh 靠它判断"有东西可刷"）。 */
  existingSteps: number;
}

export function shouldPersistRecording(decision: PersistDecision): boolean {
  switch (decision.realMode) {
    case "force-real-and-record":
      // 没有新捕获的 rounds 就没什么可写的，别拿空 steps 覆盖旧录制。
      return decision.recordedSteps > 0;
    case "refresh":
      // 只重写 hash/metadata，必须已有录制可依。
      return decision.existingSteps > 0;
    default:
      return false;
  }
}

/**
 * P0-1 可观测性：本轮打了真机（有新 recorder rounds）却按设计不写盘时，
 * 必须显式警告，否则作者会以为"跑过了录制就更新了"（旧隐式自愈行为）。
 * 典型场景：mixed 下 hash 失配。
 */
export function shouldWarnNoWrite(
  mode: "mock" | "real",
  recordedSteps: number,
  canPersist: boolean,
): boolean {
  return mode === "real" && recordedSteps > 0 && !canPersist;
}

/** 与 shouldWarnNoWrite 配对的文案（两处调用点共用，保持措辞一致）。 */
export function noWriteWarning(caseId: string, realMode: RealMode): string {
  return (
    `[record] ${caseId}: realMode=${realMode} 打了真机但按设计**不写盘**` +
    `（录制可能已过期；要更新录制请跑 test:real:record，改 prompt 文案请跑 test:real:refresh）`
  );
}

// ---------------------------------------------------------------------------
// Recording model — wraps a real model, intercepts doStream/doGenerate calls
// ---------------------------------------------------------------------------

export interface RecordingModel {
  model: LanguageModelV3;
  getRecordedRounds(): RoundRecording[];
  clearRecordedRounds(): void;
  addToolResults(roundIndex: number, results: ToolResultRecording[]): void;
}

function normalizeFinishReason(value: unknown): MockLLMResponse["finishReason"] {
  const candidate = typeof value === "string"
    ? value
    : typeof value === "object" && value !== null && "unified" in value
      ? value.unified
      : undefined;
  switch (candidate) {
    case "stop":
    case "tool-calls":
    case "length":
    case "error":
    case "content-filter":
    case "other":
      return candidate;
    default:
      return undefined;
  }
}

export function createRecordingModel(llmConfig: any): RecordingModel {
  const normalizedConfig: LLMConfig = {
    protocol: llmConfig.protocol ?? "openai",
    provider: llmConfig.provider ?? "unknown",
    model: llmConfig.model ?? "unknown",
    api_key: llmConfig.api_key ?? llmConfig.apiKey ?? "",
    base_url: llmConfig.base_url ?? llmConfig.baseUrl ?? "https://api.deepseek.com",
    max_tokens: llmConfig.max_tokens ?? llmConfig.maxTokens,
    proxy_url: llmConfig.proxy_url ?? llmConfig.proxyUrl,
    openai_store: llmConfig.openai_store ?? llmConfig.openaiStore,
  };
  const realModel = createModel(normalizedConfig);
  const recordedRounds: RoundRecording[] = [];

  const realProvider = (realModel as any).provider ?? "unknown";
  const realModelId = (realModel as any).modelId ?? "unknown";

  const wrapper: Record<string, unknown> = {
    specificationVersion: "v3",
    provider: realProvider,
    modelId: realModelId,
    supportedUrls: (realModel as any).supportedUrls ?? { "*/*": [/^https?:\/\//] },

    async doStream(_options: any) {
      const { stream, ...rest } = await (realModel as any).doStream(_options);
      const parts: any[] = [];
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
      }

      let text = "";
      const toolCalls: MockToolCall[] = [];
      for (const part of parts) {
        if (part.type === "text-delta") text += part.delta ?? "";
        if (part.type === "tool-call") {
          let parsedArgs: Record<string, unknown> = {};
          if (typeof part.input === "string") {
            try {
              parsedArgs = JSON.parse(part.input);
            } catch {
              // Tool call input was malformed/truncated — record raw input
              parsedArgs = { _raw_input: part.input, _parse_error: true };
            }
          } else {
            parsedArgs = part.input ?? {};
          }
          toolCalls.push({
            toolName: part.toolName,
            args: parsedArgs,
          });
        }
      }

      const response: MockLLMResponse = {};
      if (toolCalls.length > 0) response.toolCalls = toolCalls;
      else response.text = text || "";
      const finishPart = parts.find((part) => part.type === "finish") as { finishReason?: unknown } | undefined;
      const finishReason = normalizeFinishReason(finishPart?.finishReason);
      if (finishReason) response.finishReason = finishReason;
      recordedRounds.push({ response });

      const replayStream = new ReadableStream({
        start(controller: ReadableStreamDefaultController) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      });

      return { stream: replayStream, ...rest };
    },

    async doGenerate(_options: any) {
      const result = await (realModel as any).doGenerate(_options);

      const toolCalls: MockToolCall[] = (result.toolCalls ?? []).map((tc: any) => {
        let parsedArgs: Record<string, unknown> = {};
        if (typeof tc.input === "string") {
          try {
            parsedArgs = JSON.parse(tc.input);
          } catch {
            parsedArgs = { _raw_input: tc.input, _parse_error: true };
          }
        } else {
          parsedArgs = tc.input ?? {};
        }
        return { toolName: tc.toolName, args: parsedArgs };
      });
      const text = result.content
        ?.filter((c: any) => c.type === "text")
        .map((c: any) => c.text)
        .join("") ?? "";

      const response: MockLLMResponse = {};
      if (toolCalls.length > 0) response.toolCalls = toolCalls;
      else response.text = text || "";
      const finishReason = normalizeFinishReason(result.finishReason);
      if (finishReason) response.finishReason = finishReason;
      recordedRounds.push({ response });

      return result;
    },
  };

  return {
    model: wrapper as unknown as LanguageModelV3,
    getRecordedRounds: () => [...recordedRounds],
    clearRecordedRounds: () => { recordedRounds.length = 0; },
    addToolResults(roundIndex: number, results: ToolResultRecording[]) {
      if (roundIndex < recordedRounds.length) {
        recordedRounds[roundIndex].toolResults = results;
      }
    },
  };
}

/** Replay a role-specific transcript and fail closed when code asks for extra model calls. */
export function createStrictReplayModel(
  rounds: readonly RoundRecording[],
  options: { transformToolCalls?: MockToolCallTransform } = {},
): LanguageModelV3 {
  return createMockModel({
    multiRound: rounds.map((round) => round.response),
    strictReplay: true,
  }, options);
}

// ---------------------------------------------------------------------------
// Build a step-level recording from recorded rounds
// ---------------------------------------------------------------------------

export function buildStepRecording(
  rounds: RoundRecording[],
  userMessage: string,
  selectedNodeId: string | null,
): StepRecording {
  return {
    user_message: userMessage,
    selected_node_id: selectedNodeId,
    rounds,
  };
}

/** Build a MockLLMResponse from StepRecording rounds (for createMockModel) */
export function stepRecordingToMockResponse(step: StepRecording): MockLLMResponse {
  const responses = step.rounds.map(r => r.response);
  if (responses.length === 0) return { text: "" };
  if (responses.length === 1) return responses[0];
  return { multiRound: responses };
}

// ---------------------------------------------------------------------------
// Prompt hash — SHA-256 of base prompt + sorted tool names/schemas + Guard/LB config
// ---------------------------------------------------------------------------

export function computePromptHash(
  systemPrompt: string,
  tools: Record<string, { description?: string; inputSchema?: any }>,
  guardConfig?: Record<string, unknown>,
  loopBreakerConfig?: Record<string, unknown>,
): string {
  const toolData = Object.keys(tools).sort().map(name => ({
    name,
    schema: tools[name]?.inputSchema ?? null,
  }));
  const hashInput = JSON.stringify({ systemPrompt, tools: toolData, guardConfig, loopBreakerConfig });
  return "sha256:" + crypto.createHash("sha256").update(hashInput).digest("hex");
}

// ---------------------------------------------------------------------------
// Recorded responses file I/O
// ---------------------------------------------------------------------------

const RECORDED_FILENAME = "recorded-responses.json";

/**
 * 录制文件路径。设了 `TEST_REAL_LLM_PROFILE` 时带档案后缀，使两个模型的录制
 * 互不覆盖（`recorded-responses.<profile>.json`）；未设时与原路径一致。
 */
export function getRecordedResponsesPath(
  caseDir: string,
  profile: string | null = getActiveLlmProfile(),
): string {
  return path.join(caseDir, profile ? `recorded-responses.${profile}.json` : RECORDED_FILENAME);
}

export async function loadRecordedResponses(
  caseDir: string,
  profile: string | null = getActiveLlmProfile(),
): Promise<RecordedResponses | null> {
  const filePath = getRecordedResponsesPath(caseDir, profile);
  const exists = await fse.pathExists(filePath);
  if (!exists) return null;
  try {
    return await fse.readJson(filePath);
  } catch {
    return null;
  }
}

export async function saveRecordedResponses(
  caseDir: string,
  data: Omit<RecordedResponses, "version">,
  profile: string | null = getActiveLlmProfile(),
): Promise<void> {
  const filePath = getRecordedResponsesPath(caseDir, profile);
  const full: RecordedResponses = { version: 2, ...data };
  await fse.writeJson(filePath, full, { spaces: 2 });
}
