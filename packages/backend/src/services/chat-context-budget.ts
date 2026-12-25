import { asSchema, type ToolSet } from "ai";

export interface ToolSchemaEstimate {
  readonly toolCount: number;
  readonly serializedToolSchema?: string;
  readonly incompleteReasons: readonly string[];
}

/** Convert only provider-visible function definitions; never inspect or run execute. */
export async function estimateToolSchemas(tools?: ToolSet): Promise<ToolSchemaEstimate> {
  const entries = Object.entries(tools ?? {});
  const definitions: { name: string; description?: string; inputSchema: object }[] = [];
  const incompleteReasons: string[] = [];
  for (const [name, tool] of entries) {
    if (tool.type === "provider") {
      incompleteReasons.push(`provider-defined-tool:${name}`);
      continue;
    }
    try {
      if (!tool.inputSchema) throw new Error("Missing tool input schema");
      const inputSchema = await asSchema(tool.inputSchema).jsonSchema;
      if (inputSchema === null || typeof inputSchema !== "object" || Array.isArray(inputSchema)) {
        throw new Error("Invalid tool JSON schema");
      }
      definitions.push({ name, ...(tool.description === undefined ? {} : { description: tool.description }), inputSchema });
    } catch {
      incompleteReasons.push(`tool-schema-conversion-failed:${name}`);
    }
  }
  if (incompleteReasons.length > 0) return { toolCount: entries.length, incompleteReasons };
  try {
    return { toolCount: entries.length, serializedToolSchema: JSON.stringify(definitions), incompleteReasons };
  } catch {
    return { toolCount: entries.length, incompleteReasons: ["tool-schema-serialization-failed"] };
  }
}

/** Conservative diagnostics for the input assembled by ChatService. */
export interface ChatContextBudgetInput {
  readonly systemPrompt: string;
  readonly messages: readonly {
    readonly role?: string;
    readonly content: string | readonly { readonly type: string; readonly text?: string }[];
  }[];
  readonly toolCount: number;
  readonly serializedToolSchema?: string;
  readonly incompleteReasons?: readonly string[];
  /** @deprecated Pass estimateToolSchemas() instead of serializing SDK tool objects. */
  readonly toolSchema?: unknown;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens: number;
}

export interface ChatContextBudgetDiagnostic {
  readonly status: "unknown-window" | "incomplete-estimate" | "below-soft-limit" | "near-soft-limit" | "hard-limit-risk";
  readonly confidence: "low";
  readonly complete: boolean;
  readonly incompleteReasons: readonly string[];
  readonly contextWindowTokens: number | null;
  readonly maxOutputTokens: number;
  readonly safetyReserveTokens: number;
  readonly inputLimitTokens: number | null;
  readonly estimatedTextTokens: number;
  readonly estimatedToolSchemaTokens: number | null;
  readonly estimatedInputTokens: number;
  readonly estimatedTotalTokens: number;
  readonly softLimitTokens: number | null;
  readonly knownImageParts: number;
  readonly toolCount: number;
}

const SOFT_LIMIT_RATIO = 0.8;
const SAFETY_RESERVE_RATIO = 0.05;
const MIN_SAFETY_RESERVE_TOKENS = 1_024;
const REQUEST_WRAPPER_TOKENS = 64;
const MESSAGE_WRAPPER_TOKENS = 8;
const TOOL_WRAPPER_TOKENS = 64;

function isPositiveInteger(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}

/**
 * A UTF-8 byte bound plus framing overhead, not a provider tokenizer count.
 * complete means all supported costs were included, not exact tokenization.
 */
export function assessChatContextBudget(input: ChatContextBudgetInput): ChatContextBudgetDiagnostic {
  const incompleteReasons = new Set(input.incompleteReasons ?? []);
  let knownImageParts = 0;
  const messages = input.messages.map((message) => ({
    role: message.role ?? "user",
    content: typeof message.content === "string" ? message.content : message.content.map((part) => {
      if (part.type === "image") {
        knownImageParts += 1;
        incompleteReasons.add("unpriced-image-input");
      } else if (part.type !== "text" || typeof part.text !== "string") {
        incompleteReasons.add("unsupported-message-part");
      }
      return { type: part.type, ...(part.text === undefined ? {} : { text: part.text }) };
    }),
  }));
  const estimatedTextTokens = Buffer.byteLength(JSON.stringify({ system: input.systemPrompt, messages }), "utf8")
    + REQUEST_WRAPPER_TOKENS + (messages.length + 1) * MESSAGE_WRAPPER_TOKENS;
  const contextWindowTokens = isPositiveInteger(input.contextWindowTokens) ? input.contextWindowTokens : null;
  if (contextWindowTokens === null) incompleteReasons.add("unknown-window");
  const validOutputReserve = isPositiveInteger(input.maxOutputTokens);
  if (!validOutputReserve) incompleteReasons.add("invalid-output-reserve");
  const safetyReserveTokens = Math.max(MIN_SAFETY_RESERVE_TOKENS, Math.ceil((contextWindowTokens ?? 0) * SAFETY_RESERVE_RATIO));
  const availableInput = contextWindowTokens === null || !validOutputReserve
    ? null : contextWindowTokens - input.maxOutputTokens - safetyReserveTokens;
  if (availableInput !== null && availableInput <= 0) incompleteReasons.add("invalid-output-reserve");
  const inputLimitTokens = availableInput !== null && availableInput > 0 ? availableInput : null;
  let estimatedToolSchemaTokens: number | null = 0;
  if (!Number.isSafeInteger(input.toolCount) || input.toolCount < 0) {
    incompleteReasons.add("invalid-tool-count");
    estimatedToolSchemaTokens = null;
  } else if (input.toolCount > 0) {
    if (typeof input.serializedToolSchema !== "string" || input.serializedToolSchema.trim().length === 0
      || (input.incompleteReasons?.length ?? 0) > 0) {
      incompleteReasons.add("unpriced-tool-schema");
      estimatedToolSchemaTokens = null;
    } else {
      estimatedToolSchemaTokens = Buffer.byteLength(input.serializedToolSchema, "utf8") + TOOL_WRAPPER_TOKENS;
    }
  }
  const estimatedInputTokens = estimatedTextTokens + (estimatedToolSchemaTokens ?? 0);
  const estimatedTotalTokens = estimatedInputTokens + (validOutputReserve ? input.maxOutputTokens : 0) + safetyReserveTokens;
  const softLimitTokens = inputLimitTokens === null ? null : Math.floor(inputLimitTokens * SOFT_LIMIT_RATIO);
  const complete = incompleteReasons.size === 0;
  const status = contextWindowTokens === null ? "unknown-window"
    : !complete || inputLimitTokens === null || softLimitTokens === null ? "incomplete-estimate"
      : estimatedInputTokens >= inputLimitTokens ? "hard-limit-risk"
        : estimatedInputTokens >= softLimitTokens ? "near-soft-limit" : "below-soft-limit";

  return {
    status, confidence: "low", complete, incompleteReasons: [...incompleteReasons],
    contextWindowTokens, maxOutputTokens: input.maxOutputTokens, safetyReserveTokens, inputLimitTokens,
    estimatedTextTokens, estimatedToolSchemaTokens, estimatedInputTokens, estimatedTotalTokens,
    softLimitTokens, knownImageParts, toolCount: input.toolCount,
  };
}
