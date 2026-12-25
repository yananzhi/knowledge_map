import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { ChatCompaction, ChatSession } from "@knowledge-world/shared";
import type { ChatModelMessage } from "./chat-service.js";
import type { LLMConfig } from "./llm/llm.js";
import { logWarn } from "./logger.js";
import { buildCompactionPrompt, createCompactionCheckpoint, prepareCompaction } from "./chat-compaction.js";
import {
  COMPACTION_OUTPUT_TOKENS, COMPACTION_SYSTEM_PROMPT, generateCompactionSummary,
} from "./chat-compaction-summary.js";
import { assessChatContextBudget, type ChatContextBudgetDiagnostic } from "./chat-context-budget.js";
import { sessionTurnRegistry, type SessionTurnLease } from "./concurrency/session-turn-registry.js";

export interface AutoCompactionTurn {
  readonly enabled: boolean;
  readonly protectedMessageId: string;
  readonly lease: SessionTurnLease;
  readonly onEvent?: (event: AutoCompactionEvent) => Promise<void>;
}

export interface AutoCompactionEvent {
  readonly event: "auto_compaction";
  readonly outcome: "skipped" | "completed" | "failed" | "cancelled";
  readonly reason: string;
  readonly sessionId: string;
  readonly before: ChatContextBudgetDiagnostic;
  readonly after?: ChatContextBudgetDiagnostic;
  readonly coveredThroughMessageId?: string;
  readonly summaryInputTokens?: number;
  readonly summaryOutputTokens?: number;
}

/** A local admission failure must never take the generic provider retry path. */
export class ChatContextBudgetError extends Error {
  constructor() {
    super("当前上下文超过自动压缩的保守输入预算，未发送模型请求。请减少输入、调整模型输出预留或新建会话。");
    this.name = "ChatContextBudgetError";
  }
}

interface AutoCompactionInput {
  readonly userId: string;
  readonly session: ChatSession;
  readonly turn: AutoCompactionTurn;
  readonly config: LLMConfig;
  readonly modelOverride?: LanguageModelV3;
  readonly signal?: AbortSignal;
  readonly messages: ChatModelMessage[];
  readonly assess: (messages: readonly ChatModelMessage[]) => ChatContextBudgetDiagnostic;
  readonly rebuild: (checkpoint: ChatCompaction) => Promise<ChatModelMessage[]>;
  readonly publish: (checkpoint: ChatCompaction) => Promise<boolean>;
}

function ownsTurn(input: AutoCompactionInput): boolean {
  const { lease } = input.turn;
  return !lease.released && lease.userId === input.userId && lease.sessionId === input.session.id
    && sessionTurnRegistry.state(input.userId, input.session.id).holder?.turnId === lease.turnId;
}

/** One attempt at a new user-turn boundary; no file/Git lock spans the model call. */
export async function runAutomaticCompaction(input: AutoCompactionInput): Promise<ChatModelMessage[]> {
  const before = input.assess(input.messages);
  const emit = async (details: Omit<AutoCompactionEvent, "event" | "sessionId" | "before">): Promise<void> => {
    const event: AutoCompactionEvent = { event: "auto_compaction", sessionId: input.session.id, before, ...details };
    logWarn("chat-service: automatic compaction", { userId: input.userId, ...event });
    try {
      await input.turn.onEvent?.(event);
    } catch (error) {
      logWarn("chat-service: compaction trace write failed", { error: error instanceof Error ? error.message : String(error) });
    }
  };
  const fallback = async (reason: string, outcome: "skipped" | "failed" = "skipped"): Promise<ChatModelMessage[]> => {
    await emit({ outcome, reason });
    if (before.complete && before.status === "hard-limit-risk") throw new ChatContextBudgetError();
    return input.messages;
  };

  if (!input.turn.enabled || !ownsTurn(input)) return input.messages;
  input.signal?.throwIfAborted();
  if (!before.complete) return fallback(`incomplete-budget:${before.incompleteReasons.join(",")}`);
  if (before.status === "below-soft-limit") return input.messages;

  const plan = prepareCompaction(input.session.messages, input.session.compaction, input.turn.protectedMessageId);
  if (!plan) return fallback("no-completed-prefix");
  const summaryBudget = assessChatContextBudget({
    systemPrompt: COMPACTION_SYSTEM_PROMPT,
    messages: [{ content: buildCompactionPrompt(plan) }],
    toolCount: 0,
    contextWindowTokens: input.config.context_window_tokens,
    maxOutputTokens: COMPACTION_OUTPUT_TOKENS,
  });
  if (!summaryBudget.complete || summaryBudget.status === "hard-limit-risk") return fallback("summary-input-too-large");

  try {
    const summary = await generateCompactionSummary(input.config, plan, { signal: input.signal, modelOverride: input.modelOverride });
    input.signal?.throwIfAborted();
    if (!ownsTurn(input)) return fallback("turn-lease-changed");
    const checkpoint = createCompactionCheckpoint(plan, summary.text, input.config.model);
    const replacement = await input.rebuild(checkpoint);
    const after = input.assess(replacement);
    if (!after.complete || after.estimatedInputTokens >= before.estimatedInputTokens) return fallback("projection-did-not-shrink");
    if (after.status === "hard-limit-risk") return fallback("retained-context-too-large");
    input.signal?.throwIfAborted();
    if (!ownsTurn(input) || !await input.publish(checkpoint)) return fallback("session-changed");
    await emit({
      outcome: "completed", reason: "pressure", after,
      coveredThroughMessageId: checkpoint.covered_through_message_id,
      summaryInputTokens: summary.inputTokens, summaryOutputTokens: summary.outputTokens,
    });
    return replacement;
  } catch (error) {
    if (input.signal?.aborted) {
      await emit({ outcome: "cancelled", reason: "user-cancelled" });
      input.signal.throwIfAborted();
    }
    if (error instanceof ChatContextBudgetError) throw error;
    // Provider errors can include the response body or authorization details.
    // Keep trace reasons stable and never persist that untrusted text here.
    return fallback(error instanceof Error && error.name === "TimeoutError" ? "summary-timeout" : "summary-failed", "failed");
  }
}
