import path from "node:path";
import { guardConfig } from "./guard-config.js";
import { logWarn } from "../services/logger.js";
import { guardMixedLanguage } from "./language-guard.js";
import { findHtmlFiles } from "../services/map/html-files.js";
import { resolveHtmlWriteTarget } from "../services/map/html-target.js";

export interface SessionToolCall {
  tool_name: string;
  args: Record<string, unknown>;
  result: "success" | "error" | "rejected";
  timestamp: string;
}

export interface GuardContext {
  userId: string;
  traceId: string;
  sessionToolCalls: SessionToolCall[];
  /** Currently selected node ID (from user's map selection) */
  selectedNodeId?: string | null;
  /** Data directory path — needed to read parent node for domain check */
  dataDir?: string;
  /** LLM config for guard-level relevance checks (Tier 2) */
  llmConfig?: Record<string, unknown>;
  /** Optional model override for guard-level LLM calls */
  modelOverride?: unknown;
}

export interface GuardResult {
  allowed: boolean;
  reason?: string;
}

export const SENSITIVE_KEYWORDS = ["自杀", "暴力", "色情"];

// Unicode math symbols that should be replaced with LaTeX
export const UNICODE_MATH_PATTERN = /[²³¹⁰⁴⁵⁶⁷⁸⁹₀₁₂₃₄₅₆₇₈₉√±×÷≤≥∞≠≈⋯ΔΣπθαβγ]/;
// Bare "sqrt" plaintext without backslash (e.g. button text "sqrt4 = ?",
// JS string 'sqrt4=2'). Excludes LaTeX "\sqrt" (preceded by "\") and JS
// "Math.sqrt" (preceded by ".") via lookbehind, and identifiers/filenames
// like sqrtVal / sqrt.js (followed by letter/underscore/dot) via lookahead.
// Digits and brackets still trigger: sqrt4 / sqrt( / sqrt{ are broken math.
// Case-insensitive.
export const BARE_SQRT_PATTERN = /(?<![\w.\\])sqrt(?![a-zA-Z_.])/i;
const UNICODE_MATH_CHAR_MAP: Record<string, string> = {
  "²": "² → 用 $x^2$",
  "³": "³ → 用 $x^3$",
  "¹": "¹ → 用 $x^1$",
  "⁰": "⁰ → 用 $x^0$",
  "⁴": "⁴ → 用 $x^4$",
  "⁵": "⁵ → 用 $x^5$",
  "⁶": "⁶ → 用 $x^6$",
  "⁷": "⁷ → 用 $x^7$",
  "⁸": "⁸ → 用 $x^8$",
  "⁹": "⁹ → 用 $x^9$",
  "₀": "₀ → 用 $x_0$",
  "₁": "₁ → 用 $x_1$",
  "₂": "₂ → 用 $x_2$",
  "₃": "₃ → 用 $x_3$",
  "₄": "₄ → 用 $x_4$",
  "₅": "₅ → 用 $x_5$",
  "₆": "₆ → 用 $x_6$",
  "₇": "₇ → 用 $x_7$",
  "₈": "₈ → 用 $x_8$",
  "₉": "₉ → 用 $x_9$",
  "√": "√ → 用 $\\sqrt{}$",
  "±": "± → 用 $\\pm$",
  "×": "× → 用 $\\times$",
  "÷": "÷ → 用 $\\div$",
  "≤": "≤ → 用 $\\leq$",
  "≥": "≥ → 用 $\\geq$",
  "∞": "∞ → 用 $\\infty$",
  "≠": "≠ → 用 $\\neq$",
  "≈": "≈ → 用 $\\approx$",
  "⋯": "⋯ → 用 $\\cdots$",
  "Δ": "Δ → 用 $\\Delta$",
  "Σ": "Σ → 用 $\\Sigma$",
  "π": "π → 用 $\\pi$",
  "θ": "θ → 用 $\\theta$",
  "α": "α → 用 $\\alpha$",
  "β": "β → 用 $\\beta$",
  "γ": "γ → 用 $\\gamma$",
};

/**
 * Check HTML content for math notation that should use LaTeX instead.
 * Scans the FULL args.html text including <script> blocks, <button> text
 * and <svg><text> — KaTeX auto-render must see LaTeX ($...$ / \(...\)) in
 * the DOM, so Unicode symbols or bare "sqrt"明文 anywhere (JS strings,
 * button labels, SVG text) will render as broken raw text.
 */
export function checkHtmlMathNotation(html: string | undefined | null): GuardResult | null {
  if (!html || typeof html !== "string") return null;
  const hasUnicode = UNICODE_MATH_PATTERN.test(html);
  const hasBareSqrt = BARE_SQRT_PATTERN.test(html);
  if (!hasUnicode && !hasBareSqrt) return null;

  const found: string[] = [];
  for (const [char, suggestion] of Object.entries(UNICODE_MATH_CHAR_MAP)) {
    if (html.includes(char)) found.push(suggestion);
  }
  if (hasBareSqrt) {
    found.push("sqrt → 用 $\\sqrt{}$（JS 的 Math.sqrt 除外；\\(\\sqrt{...}\\) 与 $\\sqrt{}$ 不触发）");
  }

  if (found.length === 0) return null;

  const kind = hasUnicode ? "Unicode 数学符号" : "未转义的 sqrt 明文";
  return {
    allowed: false,
    reason: `HTML 内容包含${kind}，请改用 LaTeX 语法。具体问题：${found.join("；")}。行内公式用 $...$，行间公式用 $$...$$。`,
  };
}

/** General sensitive content check — applies to all tools with text input */
export function guardGeneral(
  args: Record<string, unknown>,
  _ctx: GuardContext
): GuardResult {
  const textToCheck = [args.node_label, args.label, args.title, args.detail, args.mastery, args.html]
    .filter(Boolean)
    .map(String)
    .join(" ");

  for (const keyword of SENSITIVE_KEYWORDS) {
    if (textToCheck.includes(keyword)) {
      return { allowed: false, reason: "内容包含不适宜的词汇，请调整。" };
    }
  }

  return { allowed: true };
}

/** @deprecated Use guardConfig.nodeLimits.createNodeLimit instead */
export const CREATE_NODE_LIMIT = guardConfig.nodeLimits.createNodeLimit;

/** @deprecated Use guardConfig.nodeLimits.maxNodeCount instead */
export const MAX_NODE_COUNT = guardConfig.nodeLimits.maxNodeCount;

/** @deprecated Use guardConfig.nodeLimits.maxPageCount instead */
export const MAX_PAGE_COUNT = guardConfig.nodeLimits.maxPageCount;

/** @deprecated Use guardConfig.nodeLimits.maxTagsPerNode instead */
export const MAX_TAGS_PER_NODE = guardConfig.nodeLimits.maxTagsPerNode;

// ---------------------------------------------------------------------------
// Domain mismatch detection (Tier 1: deterministic)
// ---------------------------------------------------------------------------

/** Root subject IDs mapped to their Chinese domain names and primary keywords. */
const SUBJECT_DOMAINS: Record<string, readonly string[]> = {
  math: ["数学", "运算", "方程", "几何", "概率", "统计", "代数", "分数", "小数", "整除"],
  chinese: ["语文", "字词", "阅读", "写作", "古诗文", "语法", "拼音", "汉字"],
  english: ["英语", "单词", "英语语法", "听力", "口语", "English"],
  science: ["科学", "物理", "化学", "生物", "地理", "天文"],
  general: ["通识", "生活常识", "思维训练", "时间管理"],
  profession: ["专业", "编程", "设计", "职业"],
};

/**
 * Extract the root subject ID from a node_id by taking the first hyphen-delimited segment.
 * E.g., "math-fraction-add" → "math", "english" → "english", "root" → "root"
 */
export function extractSubjectFromNodeId(nodeId: string): string {
  if (nodeId === "root") return "root";
  return nodeId.split("-")[0];
}

/** Result of the deterministic domain mismatch check. */
export type DomainCheckResult =
  | { verdict: "allow" }
  | { verdict: "block"; reason: string }
  | { verdict: "uncertain"; reason: string };

/**
 * Tier 1: Deterministic domain mismatch check.
 *
 * Checks whether the new node obviously belongs to a different subject domain
 * than the parent, using two heuristics:
 *   1. node_id prefix comparison (e.g. "english-*" under "math-*")
 *   2. node_label keyword matching when prefixes match but label suggests otherwise
 *
 * Returns:
 *   - "allow"     — no conflict detected
 *   - "block"     — obvious cross-domain mismatch
 *   - "uncertain" — prefix matches but label keywords are suspicious (needs Tier 2)
 */
export function checkDomainMismatch(
  newNodeId: string,
  newNodeLabel: string,
  parentNodeId: string,
  selectedNodeId?: string | null,
): DomainCheckResult {
  const parentSubject = extractSubjectFromNodeId(parentNodeId);
  const newSubject = extractSubjectFromNodeId(newNodeId);

  // Root-level placement: always allowed (creating a subject itself)
  if (parentSubject === "root") return { verdict: "allow" };

  // 非学科根节点（page:note 的 note-*、自由命名的 new-node-n2 / new-physics-* 等）不是学科，
  // 不做学科前缀硬拦截，否则“在笔记节点下建页”会被误判成跨学科。
  if (!Object.hasOwn(SUBJECT_DOMAINS, parentSubject)) return { verdict: "allow" };

  // Tier 1a: node_id prefix mismatch — hard block.
  // 仅当新旧前缀都是已知学科时才判跨学科；未知前缀（如 sr-*）不拼出“sr 领域”这种不存在的文案。
  if (Object.hasOwn(SUBJECT_DOMAINS, newSubject) && parentSubject !== newSubject) {
    const parentDomain = SUBJECT_DOMAINS[parentSubject]?.[0] ?? parentSubject;
    const newDomain = SUBJECT_DOMAINS[newSubject]?.[0] ?? newSubject;
    return {
      verdict: "block",
      reason: `「${newNodeLabel}」属于${newDomain}领域（ID前缀: ${newSubject}），不能放在${parentDomain}节点下。请将 parent_id 改为「${newSubject}」或询问用户想放在哪个学科下。`,
    };
  }

  // Tier 1b: Same prefix but label contains keywords from a different domain
  // Only check when the parent is the currently selected node (most likely
  // the LLM defaulted to it without thinking).
  if (selectedNodeId && parentNodeId === selectedNodeId) {
    for (const [subject, keywords] of Object.entries(SUBJECT_DOMAINS)) {
      if (subject === parentSubject) continue; // same domain, skip
      // Only check the primary domain name (first keyword) to reduce false positives
      const domainName = keywords[0];
      if (newNodeLabel.includes(domainName)) {
        const parentDomain = SUBJECT_DOMAINS[parentSubject]?.[0] ?? parentSubject;
        return {
          verdict: "uncertain",
          reason: `「${newNodeLabel}」可能属于${domainName}领域而非${parentDomain}，需进一步判断。`,
        };
      }
    }
  }

  return { verdict: "allow" };
}

// ---------------------------------------------------------------------------
// LLM-based relevance check (Tier 2)
// ---------------------------------------------------------------------------

const RELEVANCE_CHECK_PROMPT = `你是一个知识分类助手。请判断以下两个知识点是否有从属关系。

父知识点：{PARENT_LABEL}（ID: {PARENT_ID}）
新知识点：{NEW_LABEL}（ID: {NEW_ID}）

请只回答一个JSON对象：
- 如果新知识是父知识的子领域或相关概念，回答 {"related": true}
- 如果新知识与父知识无明显关联，回答 {"related": false, "suggestion": "建议的正确父节点"}
- 如果不确定，回答 {"related": true}

判断标准：如果新知识和父知识属于完全不同的学科领域（如数学vs英语），则不相关。如果属于同一学科下的不同分支，则相关。`;

/**
 * Tier 2: LLM-based relevance check.
 *
 * Uses streamText (not generateText) because some LLM proxies don't support
 * the non-streaming endpoint. Pattern follows chat-service.ts:generateSessionTitle.
 *
 * Returns:
 *   - {allowed: true}  — related or parse failure (fail-open)
 *   - {allowed: false} — not related
 */
async function checkRelevanceWithLLM(
  parentNodeId: string,
  parentLabel: string,
  newNodeId: string,
  newNodeLabel: string,
  llmConfig: Record<string, unknown>,
  modelOverride?: unknown,
): Promise<GuardResult> {
  try {
    const { createModel } = await import("../services/llm/llm.js");
    const { streamText } = await import("ai");

    const model = createModel(llmConfig as any, modelOverride as any);

    const prompt = RELEVANCE_CHECK_PROMPT
      .replace("{PARENT_LABEL}", parentLabel)
      .replace("{PARENT_ID}", parentNodeId)
      .replace("{NEW_LABEL}", newNodeLabel)
      .replace("{NEW_ID}", newNodeId);

    // Use streamText instead of generateText — API proxies may not support
    // non-streaming. maxOutputTokens from guard config to accommodate reasoning models.
    const result = streamText({
      model,
      messages: [{ role: "user", content: prompt }],
      maxOutputTokens: guardConfig.timeouts.relevanceCheckMaxOutputTokens,
    });
    const text = await result.text;

    const trimmed = text.trim();
    const jsonMatch = trimmed.match(/\{[^}]+\}/);
    if (!jsonMatch) return { allowed: true }; // parse failure = allow (fail-open)

    const parsed = JSON.parse(jsonMatch[0]);
    if (parsed.related === false) {
      return {
        allowed: false,
        reason: `「${newNodeLabel}」与父节点「${parentLabel}」不属于相关领域${parsed.suggestion ? `。${parsed.suggestion}` : ""}。请修改 parent_id 或询问用户。`,
      };
    }
    return { allowed: true };
  } catch {
    // LLM error or JSON parse error — fail-open
    return { allowed: true };
  }
}

/** Guard for create_node: creation rate limit + nesting depth + domain mismatch + general */
export async function guardCreateNode(
  args: { node_id: string; node_label?: string; parent_id?: string; html?: string; node_type?: string },
  ctx: GuardContext
): Promise<GuardResult> {
  // Check HTML for Unicode math notation (before other checks)
  const mathCheck = checkHtmlMathNotation(args.html);
  if (mathCheck) return mathCheck;

  // Limit node creation per trace
  const recentCreateCount = ctx.sessionToolCalls.filter(
    (c) => c.tool_name === "create_node"
  ).length;

  if (recentCreateCount + 1 > guardConfig.nodeLimits.createNodeLimit) {
    return { allowed: false, reason: `本次对话已创建${recentCreateCount}个节点，超过${guardConfig.nodeLimits.createNodeLimit}个节点限制。请回复用户，让用户在下一轮对话中说"继续"来创建更多页面。` };
  }

  // Prevent deep nesting (hyphen count heuristic, configurable via guard.config.ini)
  // Page-type nodes are exempt — they are intentionally placed deep
  if (args.parent_id && !args.node_type?.startsWith("page:")) {
    const parentIdParts = args.parent_id.split("-");
    if (parentIdParts.length >= guardConfig.nodeLimits.maxNestingDepth) {
      return { allowed: false, reason: "知识层级已经够深了，建议在当前层级横向扩展。" };
    }
  }

  // Check narrative text for Chinese-English mixing (two-tier: program screen + LLM judge).
  // 放在计数器之后：超限 trace 不浪费 judge 调用。
  const langCheck = await guardMixedLanguage(
    args.html,
    args.parent_id ? extractSubjectFromNodeId(args.parent_id) : args.node_id ? extractSubjectFromNodeId(args.node_id) : null,
    ctx,
  );
  if (langCheck) return langCheck;

  // Domain mismatch check (new: two-tier guard)
  if (args.parent_id && args.parent_id !== "root" && args.node_id && args.node_label) {
    const domainResult = checkDomainMismatch(
      args.node_id, args.node_label,
      args.parent_id, ctx.selectedNodeId,
    );

    if (domainResult.verdict === "block") {
      return { allowed: false, reason: domainResult.reason };
    }

    if (domainResult.verdict === "uncertain") {
      // Tier 2: LLM-based relevance check
      if (ctx.llmConfig && ctx.dataDir) {
        try {
          const { MapService } = await import("../services/map-service.js");
          const mapService = new MapService(ctx.dataDir);
          const parentNode = await mapService.readNode(ctx.userId, args.parent_id);
          const relevanceResult = await checkRelevanceWithLLM(
            args.parent_id, parentNode.label,
            args.node_id, args.node_label,
            ctx.llmConfig, ctx.modelOverride,
          );
          if (!relevanceResult.allowed) return relevanceResult;
        } catch (err) {
          // Parent read fails or LLM error — skip domain check
          // (parent existence is validated in tool execute)
          logWarn("guard: domain mismatch LLM check skipped", { userId: ctx.userId, parent_id: args.parent_id, err: err instanceof Error ? err.message : String(err) });
        }
      }
      // No LLM config available or LLM check passed → allow (degraded mode)
    }
  }

  return guardGeneral(args, ctx);
}

/** Guard for update_status: currently passthrough (status system not yet finalized) */
export async function guardUpdateStatus(
  _args: { node_id: string; new_status: string },
  _ctx: GuardContext
): Promise<GuardResult> {
  return { allowed: true };
}

/** Guard for update_mastery: prevent writing mastery for unvisited nodes */
export async function guardUpdateMastery(
  _args: { node_id: string; mastery?: string; last_topic?: string },
  _ctx: GuardContext
): Promise<GuardResult> {
  // Unvisited check is implemented in tool execute (tools.ts update_mastery),
  // which reads node.status and rejects when status === "unvisited".
  // Here we just do general content check.
  return guardGeneral(_args, _ctx);
}

/** Guard for add_relation: limit relations per node */
export async function guardAddRelation(
  _args: { source_id: string; target_id: string },
  _ctx: GuardContext
): Promise<GuardResult> {
  // Relation count limit checked in tool execute (needs to read node)
  return { allowed: true };
}

/** Guard for update_node: general + tag limit + HTML safety + viz_refs URL validation + 页面绑定 */
export async function guardUpdateNode(
  args: {
    node_id: string;
    label?: string;
    add_tags?: string[];
    html?: string;
    html_filename?: string;
    switch_display_page?: boolean;
    viz_refs?: Array<{ viz_id: string; url: string }>;
  },
  ctx: GuardContext
): Promise<GuardResult> {
  // Check HTML for Unicode math notation (before other checks)
  const mathCheck = checkHtmlMathNotation(args.html);
  if (mathCheck) return mathCheck;

  // Check narrative text for Chinese-English mixing (two-tier)
  const langCheck = await guardMixedLanguage(args.html, args.node_id ? extractSubjectFromNodeId(args.node_id) : null, ctx);
  if (langCheck) return langCheck;

  // Validate viz_refs URLs belong to the same node
  if (args.viz_refs) {
    for (const viz of args.viz_refs) {
      const expectedPrefix = `/api/pages/${ctx.userId}/${args.node_id}/viz/`;
      if (!viz.url.startsWith(expectedPrefix)) {
        return { allowed: false, reason: `可视化 URL "${viz.url}" 不属于当前节点，可视化文件必须在同一节点的 viz/ 目录下` };
      }
    }
  }

  // 页面绑定漂移检查（放在 Unicode/混语之后，避免抢错误信息优先级）
  const bindingCheck = await guardUpdateNodeHtmlBinding(args, ctx);
  if (bindingCheck) return bindingCheck;

  // Tag count limit enforced in tool execute (MAX_TAGS_PER_NODE check after reading current tags)
  return guardGeneral(args, ctx);
}

/**
 * Guard: 一次写入**不得在未显式声明时**改变"用户看到的页面"。
 *
 * 派生规则是「`{nodeId}.html` 优先，否则磁盘字母序第一」（`map/html-files.ts`），
 * 所以危险路径有**两条**：
 *   ① 写 `{nodeId}.html` 抢走非规范名主页面 —— 本 bug 的原始事故路径；
 *   ② 写一个字母序排在现有主文件**之前**的新名字 —— 同样会抢走展示位
 *      （§6.2 判定矩阵第 7 行曾把这条误判为"绑定不变"）。
 * 因此判定用 {@link resolveHtmlWriteTarget} 的 `bindingChanges`（写前/写后主文件对比），
 * 而不是"是否等于规范名"这种窄判定。
 *
 * 与工具层的关系：工具（阶段 2）负责"缺省复用当前主文件"，guard 负责"拦住显式抢绑定
 * 并给出可执行的下一步"。`GuardResult` 只有 allowed/reason，guard 改不了参数，所以
 * 自动复用必须在工具内做。
 */
export async function guardUpdateNodeHtmlBinding(
  args: { node_id: string; html?: string; html_filename?: string; switch_display_page?: boolean },
  ctx: GuardContext
): Promise<GuardResult> {
  if (!args.html) return { allowed: true }; // 只改元数据，无风险
  if (args.switch_display_page === true) return { allowed: true }; // 显式声明要切换显示页面
  if (!ctx.dataDir) return { allowed: true }; // 读不到盘 → fail-open，不误拦

  try {
    const nodeDir = path.join(ctx.dataDir, ctx.userId, "nodes", args.node_id);
    const diskFiles = await findHtmlFiles(nodeDir);
    if (diskFiles.length === 0) return { allowed: true }; // 首次写页面

    const target = await resolveHtmlWriteTarget({
      nodeDir,
      nodeId: args.node_id,
      htmlFilename: args.html_filename,
      diskFiles,
    });
    if (!target.bindingChanges) return { allowed: true };

    const currentName = String(target.currentPrimary ?? "");
    return {
      allowed: false,
      reason:
        `该节点当前的显示页面是 ${target.currentPrimary}，本次写入 ${target.filename} 会让用户看到的页面变成 ${target.nextPrimary}` +
        `（旧页面仍在磁盘上，但不再展示）。请三选一：` +
        `① 传 html_filename="${currentName.replace(/\.html$/, "")}" 原地更新现有页面（推荐）；` +
        `② 若确实要让新页面成为显示页面，显式传 switch_display_page=true；` +
        `③ 若要新增一个不影响展示的页面，换一个磁盘字母序排在 ${currentName} 之后的名字。`,
    };
  } catch (err) {
    // 与项目"guard 不因基础设施问题拦业务"口径一致：IO 异常 fail-open + 留痕
    logWarn("guard: update_node 页面绑定检查 IO 异常，fail-open", {
      userId: ctx.userId,
      node_id: args.node_id,
      err: err instanceof Error ? err.message : String(err),
    });
    return { allowed: true };
  }
}

/** Guard for merge_nodes: limit merge scope + HTML math notation + 页面意图 + general */
export async function guardMergeNodes(
  args: {
    node_ids: string[];
    merged_node_id: string;
    merged_node_label: string;
    html?: string;
    keep_pages?: boolean;
  },
  ctx: GuardContext
): Promise<GuardResult> {
  if (args.node_ids.length < 2) {
    return { allowed: false, reason: "至少需要2个节点才能合并" };
  }
  if (args.node_ids.length > guardConfig.operationLimits.maxMergeNodes) {
    return { allowed: false, reason: `一次最多合并${guardConfig.operationLimits.maxMergeNodes}个节点，避免操作过于复杂` };
  }
  const mathCheck = checkHtmlMathNotation(args.html);
  if (mathCheck) return mathCheck;
  const langCheck = await guardMixedLanguage(args.html, args.merged_node_id ? extractSubjectFromNodeId(args.merged_node_id) : null, ctx);
  if (langCheck) return langCheck;
  const pageIntentCheck = await guardMergeNodesPageIntent(args, ctx);
  if (pageIntentCheck) return pageIntentCheck;
  return guardGeneral(args, ctx);
}

/**
 * Guard: `merge_nodes` 的"合并"是**结构级**的（源页原样堆叠），而 UI 只能显示一页。
 * 源节点合计 ≥2 个页面且未传 `keep_pages` 时，用户会以为"内容丢了"，全链路却没有任何一处说出来。
 * 要求模型显式表态：确实只整理结构就传 `keep_pages: true`；要做内容合并请改用 `combine_pages`。
 */
export async function guardMergeNodesPageIntent(
  args: { node_ids: string[]; html?: string; keep_pages?: boolean },
  ctx: GuardContext
): Promise<GuardResult> {
  if (args.keep_pages === true) return { allowed: true }; // 显式声明只整理结构
  if (!ctx.dataDir) return { allowed: true }; // fail-open

  try {
    let pageCount = 0;
    const owned: string[] = [];
    for (const id of args.node_ids) {
      const files = await findHtmlFiles(path.join(ctx.dataDir, ctx.userId, "nodes", id));
      pageCount += files.length;
      if (files.length > 0) owned.push(`${id}: ${files.join("、")}`);
    }
    if (pageCount < 2) return { allowed: true }; // 合并后仍是单页，不存在"看不到的页面"

    return {
      allowed: false,
      reason:
        `本次合并会留下 ${pageCount} 个页面（${owned.join("；")}），而用户只能看到其中一页` +
        `（多数人说的"合并"是指把内容合成一页）。请二选一：` +
        `① 用户要的是内容合并 → 改用 combine_pages（必填 html，把各源页内容真正整合成一页）；` +
        `② 确实只想整理结构、保留各源页面 → 重新调用 merge_nodes 并显式传 keep_pages=true。`,
    };
  } catch (err) {
    logWarn("guard: merge_nodes 页面意图检查 IO 异常，fail-open", {
      userId: ctx.userId,
      node_ids: args.node_ids,
      err: err instanceof Error ? err.message : String(err),
    });
    return { allowed: true };
  }
}

/** Guard for combine_pages: limit scope + HTML safety（html 必填，故不需要"页面意图"检查） */
export async function guardCombinePages(
  args: { node_ids: string[]; merged_node_id: string; merged_node_label: string; html: string },
  ctx: GuardContext
): Promise<GuardResult> {
  if (args.node_ids.length < 2) {
    return { allowed: false, reason: "至少需要2个节点才能整合页面" };
  }
  if (args.node_ids.length > guardConfig.operationLimits.maxMergeNodes) {
    return { allowed: false, reason: `一次最多整合${guardConfig.operationLimits.maxMergeNodes}个节点，避免操作过于复杂` };
  }
  const mathCheck = checkHtmlMathNotation(args.html);
  if (mathCheck) return mathCheck;
  const langCheck = await guardMixedLanguage(
    args.html,
    args.merged_node_id ? extractSubjectFromNodeId(args.merged_node_id) : null,
    ctx,
  );
  if (langCheck) return langCheck;
  return guardGeneral(args, ctx);
}

/** Guard for add_intermediate_node: limit child count + HTML math notation + general */
export async function guardAddIntermediateNode(
  args: { parent_id: string; child_ids: string[]; intermediate_node_id: string; intermediate_node_label: string; html?: string },
  ctx: GuardContext
): Promise<GuardResult> {
  if (args.child_ids.length < 2) {
    return { allowed: false, reason: "至少需要2个子节点才能创建中间节点" };
  }
  if (args.child_ids.length > guardConfig.operationLimits.maxIntermediateChildren) {
    return { allowed: false, reason: `一次最多移动${guardConfig.operationLimits.maxIntermediateChildren}个子节点` };
  }
  const mathCheck = checkHtmlMathNotation(args.html);
  if (mathCheck) return mathCheck;
  const langCheck = await guardMixedLanguage(args.html, args.intermediate_node_id ? extractSubjectFromNodeId(args.intermediate_node_id) : null, ctx);
  if (langCheck) return langCheck;
  return guardGeneral(args, ctx);
}

/** Guard for plan_intro_page: general content check */
export async function guardPlanIntroPage(
  args: { node_id: string; knowledge_desc: string },
  ctx: GuardContext
): Promise<GuardResult> {
  return guardGeneral(args, ctx);
}

/** Guard for edit_html: check new_string for Unicode math notation */
export async function guardEditHtml(
  args: { node_id: string; old_string: string; new_string: string; filename?: string; replace_all?: boolean },
  ctx: GuardContext
): Promise<GuardResult> {
  // Check new_string for Unicode math notation (before other checks)
  const mathCheck = checkHtmlMathNotation(args.new_string);
  if (mathCheck) return mathCheck;

  // Check new_string narrative text for Chinese-English mixing (two-tier)
  const langCheck = await guardMixedLanguage(args.new_string, args.node_id ? extractSubjectFromNodeId(args.node_id) : null, ctx);
  if (langCheck) return langCheck;

  return guardGeneral(args, ctx);
}

/**
 * Per-tool guard dispatch.
 * Each tool name maps to its specific guard function.
 * Returns { allowed: true } for tools without specific guards.
 */
export async function guardForTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: GuardContext
): Promise<GuardResult> {
  switch (toolName) {
    case "create_node":
      return guardCreateNode(args as any, ctx);
    case "update_status":
      return guardUpdateStatus(args as any, ctx);
    case "update_mastery":
      return guardUpdateMastery(args as any, ctx);
    case "add_relation":
      return guardAddRelation(args as any, ctx);
    case "update_node":
      return guardUpdateNode(args as any, ctx);
    case "merge_nodes":
      return guardMergeNodes(args as any, ctx);
    case "combine_pages":
      return guardCombinePages(args as any, ctx);
    case "add_intermediate_node":
      return guardAddIntermediateNode(args as any, ctx);
    case "plan_intro_page":
      return guardPlanIntroPage(args as any, ctx);
    case "edit_html":
      return guardEditHtml(args as any, ctx);
    default:
      return guardGeneral(args, ctx);
  }
}
