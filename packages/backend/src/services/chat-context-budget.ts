/** Conservative diagnostics for the input assembled by ChatService. */
export interface ChatContextBudgetInput {
  readonly systemPrompt: string;
  readonly messages: readonly { readonly content: string | readonly { readonly type: string; readonly text?: string }[] }[];
  readonly toolCount: number;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens: number;
}

export interface ChatContextBudgetDiagnostic {
  readonly status: "unknown-window" | "below-soft-limit" | "near-soft-limit" | "hard-limit-risk";
  readonly confidence: "low";
  readonly contextWindowTokens: number | null;
  readonly maxOutputTokens: number;
  readonly estimatedTextTokens: number;
  readonly estimatedToolSchemaTokens: number | null;
  readonly estimatedInputTokens: number;
  readonly estimatedTotalTokens: number;
  readonly softLimitTokens: number | null;
  readonly knownImageParts: number;
  readonly toolCount: number;
}

const CHARS_PER_ESTIMATED_TOKEN = 3.5;
const SOFT_LIMIT_RATIO = 0.75;
const SAFETY_RESERVE_TOKENS = 8_192;

function contentChars(content: ChatContextBudgetInput["messages"][number]["content"]): number {
  if (typeof content === "string") return content.length;
  return content.reduce((total, part) => total + (part.type === "text" ? part.text?.length ?? 0 : 0), 0);
}

function imagePartCount(messages: ChatContextBudgetInput["messages"]): number {
  return messages.reduce((total, message) => typeof message.content === "string"
    ? total
    : total + message.content.filter((part) => part.type === "image").length, 0);
}

/**
 * Estimates text pressure for diagnostics only. It deliberately reports low
 * confidence because provider tokenization, image cost, and tool schemas vary.
 */
export function assessChatContextBudget(input: ChatContextBudgetInput): ChatContextBudgetDiagnostic {
  const textChars = input.systemPrompt.length + input.messages.reduce((total, message) => total + contentChars(message.content), 0);
  const estimatedTextTokens = Math.ceil(textChars / CHARS_PER_ESTIMATED_TOKEN);
  const contextWindowTokens = Number.isSafeInteger(input.contextWindowTokens) && (input.contextWindowTokens ?? 0) > 0
    ? input.contextWindowTokens!
    : null;
  const estimatedToolSchemaTokens = input.toolCount === 0 ? 0 : null;
  const estimatedInputTokens = estimatedTextTokens;
  const estimatedTotalTokens = estimatedInputTokens + input.maxOutputTokens + SAFETY_RESERVE_TOKENS;
  const softLimitTokens = contextWindowTokens === null ? null : Math.floor(contextWindowTokens * SOFT_LIMIT_RATIO);
  const status = softLimitTokens === null
    ? "unknown-window"
    : estimatedTotalTokens >= contextWindowTokens
      ? "hard-limit-risk"
      : estimatedTotalTokens >= softLimitTokens
        ? "near-soft-limit"
        : "below-soft-limit";

  return {
    status,
    confidence: "low",
    contextWindowTokens,
    maxOutputTokens: input.maxOutputTokens,
    estimatedTextTokens,
    estimatedToolSchemaTokens,
    estimatedInputTokens,
    estimatedTotalTokens,
    softLimitTokens,
    knownImageParts: imagePartCount(input.messages),
    toolCount: input.toolCount,
  };
}
