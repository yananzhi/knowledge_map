import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Default values (match the original hardcoded constants)
// ---------------------------------------------------------------------------

const DEFAULTS = {
  node_limits: {
    create_node_limit: 30,
    max_node_count: 500,
    max_page_count: 500,
    max_tags_per_node: 50,
    max_nesting_depth: 50,
  },
  operation_limits: {
    max_merge_nodes: 30,
    max_intermediate_children: 100,
  },
  agent_flow: {
    max_steps: 30,
    max_tool_calls: 20,
    default_timeout_seconds: 300,
    max_parallel_llm_calls: 1,
    max_nesting_depth: 3,
    llm_retry_max_attempts: 5,
    llm_retry_backoff_ms: 1_000,
    llm_retry_backoff_max_ms: 16_000,
  },
  loop_breaker: {
    max_consecutive_same_tool: 30,
    max_identical_calls: 2,
  },
  context: {
    warning_threshold: 50,
    truncate_threshold: 80,
    keep_count: 60,
  },
  timeouts: {
    guidance_timeout_ms: 60_000,
    validation_timeout_ms: 30_000,
    relevance_check_max_output_tokens: 500,
  },
};

// ---------------------------------------------------------------------------
// Typed config interface
// ---------------------------------------------------------------------------

/** CamelCased config structure — what consumers see. */
export interface GuardConfig {
  nodeLimits: {
    createNodeLimit: number;
    maxNodeCount: number;
    maxPageCount: number;
    maxTagsPerNode: number;
    maxNestingDepth: number;
  };
  operationLimits: {
    maxMergeNodes: number;
    maxIntermediateChildren: number;
  };
  agentFlow: {
    maxSteps: number;
    maxToolCalls: number;
    defaultTimeoutSeconds: number;
    /** 同时进行的 LLM HTTP 请求上限（含主 agent/子代理/title/guidance/guard
     *  等所有 LLM 交互）。默认 1 = 所有 LLM 调用串行，避免方舟等 API 并行报错。 */
    maxParallelLlmCalls: number;
    /** dispatch_child 嵌套最大深度（S9）。root=0，顶层子任务=1，子任务的子任务=2…
     *  超过此深度的 dispatch_child 被拒绝（返回错误 tool-result，父 LLM 决定放弃/换方案）。 */
    maxNestingDepth: number;
    /** LLM 可重试错误（429/5xx/网络瞬断）最大重试次数。0=不重试。 */
    llmRetryMaxAttempts: number;
    /** LLM 重试基础退避间隔（毫秒），指数增长 1x/2x/4x...。 */
    llmRetryBackoffMs: number;
    /** LLM 重试退避上限（毫秒）。 */
    llmRetryBackoffMaxMs: number;
  };
  loopBreaker: {
    maxConsecutiveSameTool: number;
    maxIdenticalCalls: number;
  };
  context: {
    warningThreshold: number;
    truncateThreshold: number;
    keepCount: number;
  };
  timeouts: {
    guidanceTimeoutMs: number;
    validationTimeoutMs: number;
    relevanceCheckMaxOutputTokens: number;
  };
}

// ---------------------------------------------------------------------------
// INI parser (simple — no external dependency)
// ---------------------------------------------------------------------------

/**
 * Parse a simple INI file into a Record<string, Record<string, string>>.
 * - Lines starting with # or ; are comments (skipped).
 * - Lines starting with [xxx] define a section.
 * - Lines like key = value define entries under the current section.
 * - Blank lines are skipped.
 * - Values are raw strings (no type coercion here — done in merge step).
 */
export function parseIni(text: string): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = {};
  let currentSection = "";

  for (const line of text.split("\n")) {
    const trimmed = line.trim();

    // Skip blank / comment lines
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) {
      continue;
    }

    // Section header: [section_name]
    const sectionMatch = trimmed.match(/^\[(\w+)\]$/);
    if (sectionMatch) {
      currentSection = sectionMatch[1];
      if (!result[currentSection]) result[currentSection] = {};
      continue;
    }

    // key = value
    const kvMatch = trimmed.match(/^(\w+)\s*=\s*(.+)$/);
    if (kvMatch && currentSection) {
      result[currentSection][kvMatch[1]] = kvMatch[2].trim();
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// INI snake_case → JS camelCase mapping
// ---------------------------------------------------------------------------

/** Map of INI section → { ini_key: js_key } */
const KEY_MAP: Record<string, Record<string, string>> = {
  node_limits: {
    create_node_limit: "createNodeLimit",
    max_node_count: "maxNodeCount",
    max_page_count: "maxPageCount",
    max_tags_per_node: "maxTagsPerNode",
    max_nesting_depth: "maxNestingDepth",
  },
  operation_limits: {
    max_merge_nodes: "maxMergeNodes",
    max_intermediate_children: "maxIntermediateChildren",
  },
  agent_flow: {
    max_steps: "maxSteps",
    max_tool_calls: "maxToolCalls",
    default_timeout_seconds: "defaultTimeoutSeconds",
    max_parallel_llm_calls: "maxParallelLlmCalls",
    max_nesting_depth: "maxNestingDepth",
    llm_retry_max_attempts: "llmRetryMaxAttempts",
    llm_retry_backoff_ms: "llmRetryBackoffMs",
    llm_retry_backoff_max_ms: "llmRetryBackoffMaxMs",
  },
  loop_breaker: {
    max_consecutive_same_tool: "maxConsecutiveSameTool",
    max_identical_calls: "maxIdenticalCalls",
  },
  context: {
    warning_threshold: "warningThreshold",
    truncate_threshold: "truncateThreshold",
    keep_count: "keepCount",
  },
  timeouts: {
    guidance_timeout_ms: "guidanceTimeoutMs",
    validation_timeout_ms: "validationTimeoutMs",
    relevance_check_max_output_tokens: "relevanceCheckMaxOutputTokens",
  },
};

// ---------------------------------------------------------------------------
// Resolve config file path (dev / tsc / bundled)
// ---------------------------------------------------------------------------

/**
 * Find guard.config.ini using candidate paths.
 * - Dev (tsx):  __dirname = packages/backend/src/ → ../../guard.config.ini
 * - tsc:        __dirname = packages/backend/dist/ → ../guard.config.ini
 * - Bundled:    __dirname = resources/backend/ → ./guard.config.ini
 */
function resolveConfigPath(): string | null {
  const dir = path.dirname(fileURLToPath(import.meta.url));

  const candidates = [
    // Bundled app: resources/backend/ → same directory
    path.resolve(dir, "guard.config.ini"),
    // tsc compiled: packages/backend/dist/agents/ → ../guard.config.ini
    path.resolve(dir, "../guard.config.ini"),
    // tsx dev: packages/backend/src/agents/ → ../../guard.config.ini
    path.resolve(dir, "../../guard.config.ini"),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  return null;
}

// ---------------------------------------------------------------------------
// Load & merge
// ---------------------------------------------------------------------------

/**
 * Load guard.config.ini, parse it, merge with defaults, and return
 * the typed GuardConfig object.
 *
 * If the file is missing or unreadable, returns defaults unchanged.
 */
export function loadGuardConfig(): GuardConfig {
  const configPath = resolveConfigPath();
  if (!configPath) {
    return snakeDefaultsToCamel(DEFAULTS);
  }

  try {
    const text = fs.readFileSync(configPath, "utf-8");
    const parsed = parseIni(text);
    return mergeWithDefaults(parsed);
  } catch {
    // File unreadable — fall back to defaults
    return snakeDefaultsToCamel(DEFAULTS);
  }
}

/** Convert snake_case defaults object to camelCase GuardConfig. */
function snakeDefaultsToCamel(d: typeof DEFAULTS): GuardConfig {
  return {
    nodeLimits: {
      createNodeLimit: d.node_limits.create_node_limit,
      maxNodeCount: d.node_limits.max_node_count,
      maxPageCount: d.node_limits.max_page_count,
      maxTagsPerNode: d.node_limits.max_tags_per_node,
      maxNestingDepth: d.node_limits.max_nesting_depth,
    },
    operationLimits: {
      maxMergeNodes: d.operation_limits.max_merge_nodes,
      maxIntermediateChildren: d.operation_limits.max_intermediate_children,
    },
    agentFlow: {
      maxSteps: d.agent_flow.max_steps,
      maxToolCalls: d.agent_flow.max_tool_calls,
      defaultTimeoutSeconds: d.agent_flow.default_timeout_seconds,
      maxParallelLlmCalls: d.agent_flow.max_parallel_llm_calls,
      maxNestingDepth: d.agent_flow.max_nesting_depth,
      llmRetryMaxAttempts: d.agent_flow.llm_retry_max_attempts,
      llmRetryBackoffMs: d.agent_flow.llm_retry_backoff_ms,
      llmRetryBackoffMaxMs: d.agent_flow.llm_retry_backoff_max_ms,
    },
    loopBreaker: {
      maxConsecutiveSameTool: d.loop_breaker.max_consecutive_same_tool,
      maxIdenticalCalls: d.loop_breaker.max_identical_calls,
    },
    context: {
      warningThreshold: d.context.warning_threshold,
      truncateThreshold: d.context.truncate_threshold,
      keepCount: d.context.keep_count,
    },
    timeouts: {
      guidanceTimeoutMs: d.timeouts.guidance_timeout_ms,
      validationTimeoutMs: d.timeouts.validation_timeout_ms,
      relevanceCheckMaxOutputTokens: d.timeouts.relevance_check_max_output_tokens,
    },
  };
}

/** Merge parsed INI values over defaults, with type coercion. */
function mergeWithDefaults(parsed: Record<string, Record<string, string>>): GuardConfig {
  const result = snakeDefaultsToCamel(DEFAULTS);

  for (const [iniSection, jsSection] of Object.entries(KEY_MAP)) {
    const parsedSection = parsed[iniSection];
    if (!parsedSection) continue;

    // Find the corresponding GuardConfig sub-object
    const target = result[jsSectionToCamel(iniSection) as keyof GuardConfig] as Record<string, number>;

    for (const [iniKey, jsKey] of Object.entries(jsSection)) {
      const rawValue = parsedSection[iniKey];
      if (rawValue === undefined) continue;

      const num = Number(rawValue);
      if (Number.isNaN(num)) continue; // skip invalid values, keep default

      target[jsKey] = num;
    }
  }

  return result;
}

/** Convert snake_case section name to camelCase (node_limits → nodeLimits). */
export function jsSectionToCamel(section: string): string {
  return section.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

// ---------------------------------------------------------------------------
// Module-level singleton — loaded once at startup
// ---------------------------------------------------------------------------

export const guardConfig: GuardConfig = loadGuardConfig();
