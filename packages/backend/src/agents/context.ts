import fse from "fs-extra";
import path from "node:path";
import { MapService } from "../services/map-service.js";
import { homeMapIdForScope } from "../services/knowledge-maps/paths.js";
import { ProfileService } from "../services/profile-service.js";
import type { LearningPlanSummary } from "../services/learning-plan-service.js";
import type { CurrentUiContext } from "@knowledge-world/shared";
import { logWarn } from "../services/logger.js";
import { CURRENT_CONTEXT_USAGE_RULES } from "./current-context-prompt.js";

export interface SelectedNode {
  id: string;
  label: string;
  status: string;
  children: string[];
  level?: string;
  grade?: string;
  tags?: string[];
  mastery?: string;
  last_topic?: string;
  node_type?: string;
  html_files?: string[];
}

export interface MapSubjectSummary {
  id: string;
  label: string;
  total_children: number;
  status_count: {
    unvisited: number;
    mastered: number;
    need_review: number;
  };
}

export interface MapSummary {
  subjects: MapSubjectSummary[];
}

export interface ActivePage {
  tabId: string;
  title: string;
  type?: string;
  url?: string;
  nodeId?: string;
  htmlFile?: string;
}

/**
 * 当前地图身份（多地图联动的核心：Agent 必须知道自己在哪张图里干活）。
 *
 * 背景 bug（2026-12-10）：V1 下会话/地图按 mapId 隔离，但系统提示词里
 * 从没有任何地图身份；空地图甚至连 map_summary 段都会被省略。用户在
 * 「量子力学」空图里说「建在这张图里」，Agent 搜了一圈发现当前图是空的，
 * 误判为「当前图不是量子力学」，用 ask_user 让用户「切换过去后告诉我
 * 已切换」——而用户本来就在目标图里，下一轮依然没有身份信息，死循环。
 */
export interface MapInfo {
  /** 地图展示名（V1 清单 name，与前端地图选择器一致，用户口中的名字） */
  name: string;
  /** V1 的 mapId（= 传给 buildAgentContext 的目录键） */
  id: string;
  /** 根节点 label（V1 清单 root_label，缺失时回落为 name） */
  rootLabel: string;
  /** 是否空图（根节点没有任何子节点） */
  isEmpty: boolean;
}

export interface AgentContext {
  selected_node: SelectedNode | null;
  recent_actions: Array<{ action: string; detail: string; ts: string }>;
  map_summary: MapSummary;
  /** 学生学习画像 L1 摘要（student + 学科统计），无 profile 时为 null（占位不抛错） */
  profile_summary: ProfileSummary | null;
  /** 进行中学习计划摘要（C3 懒加载后恒 []，字段保留做类型兼容；现读走 service） */
  plans_summary: LearningPlanSummary[];
  /** 当前活跃页面（前端 activeTab 单例，瞬时 UI 状态；未指定时为 null） */
  active_page: ActivePage | null;
  /** 当前界面上下文三槽（新前端 current_context 请求字段；缺省 = 旧客户端，走 active_page 兼容） */
  current_context?: CurrentUiContext | null;
  /**
   * 当前地图身份。V1（dataDir=`<space>/maps`）从清单解析；V0 单图、
   * 清单缺失/损坏、条目缺失时为 null（fail-open，提示词退化为旧行为）。
   */
  map_info: MapInfo | null;
}

/** 画像 L1 投影：student 可展示字段 + 学科名/统计（token 极小，注入用） */
export interface ProfileSummary {
  student: {
    level?: string;
    grade?: string;
    preferred_difficulty?: string;
    self_description?: string;
    effective_explanations?: string[];
    struggle_topics?: string[];
    common_mistakes?: string[];
  };
  inferred_student?: {
    level?: string;
    grade?: string;
    preferred_difficulty?: string;
    self_description?: string;
    inferred_at?: string;
  } | null;
  subjects: Array<{
    name: string;
    stats: {
      node_count: number;
      learned_count: number;
      weak_count: number;
      quizzes: number;
    };
  }>;
}

// Re-export prompt text constants so existing imports from "./context.js"
// (context.test.ts, run-case.ts) keep working. Definitions live in
// context-prompts.ts.
export {
  ASK_USER_PROMPT,
  BASE_SYSTEM_PROMPT,
  SIMPLE_INTRO_PROMPT,
  SINGLE_FILE_INTRO_PROMPT,
  INTRO_ITEMS_DIAGRAM,
  INTRO_ITEMS_ANIMATION,
  type IntroPageGenItems,
} from "./context-prompts.js";
import { ASK_USER_PROMPT, BASE_SYSTEM_PROMPT } from "./context-prompts.js";
// T11：SIMPLE/SINGLE_INTRO_PROMPT 与 INTRO_ITEMS_* 已搬进 html-authoring/variants.ts（runN 求值）。
// 本文件逻辑不再使用它们；context.test.ts 经上方重导出块继续取用（重导出即 import，不缺依赖）。

/** Default number of recent actions to read from actions.jsonl */
const DEFAULT_RECENT_ACTIONS_LIMIT = 10;

/**
 * Read the last N actions from {dataDir}/{userId}/actions.jsonl.
 * Returns empty array if file does not exist. Skips malformed lines with logWarn.
 */
export async function readRecentActions(
  userId: string,
  dataDir: string,
  limit: number = DEFAULT_RECENT_ACTIONS_LIMIT
): Promise<AgentContext["recent_actions"]> {
  const actionsPath = path.join(dataDir, userId, "actions.jsonl");

  let content: string;
  try {
    content = await fse.readFile(actionsPath, "utf-8");
  } catch {
    // File not found or unreadable — return empty, not an error
    return [];
  }

  const lines = content.trim().split("\n").filter(Boolean);
  const recentLines = lines.slice(-limit);

  const actions: AgentContext["recent_actions"] = [];
  for (const line of recentLines) {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      // Validate required fields for AgentContext shape
      if (typeof parsed.action === "string" && typeof parsed.ts === "string") {
        actions.push({
          action: parsed.action,
          detail: typeof parsed.detail === "string" ? parsed.detail : "",
          ts: parsed.ts,
        });
      } else {
        logWarn("context: skipping malformed action line (missing action/ts)", { userId, line });
      }
    } catch {
      logWarn("context: skipping unparseable action line", { userId, line });
    }
  }

  return actions;
}

/**
 * 将前端传来的 active_page 原始值规范化为 ActivePage | null。
 * 容错：非对象 / 缺少 tabId 视为 null；title 空时降级为"未命名页面"；
 * type/url/nodeId/htmlFile 均为可选。
 */
export function normalizeActivePage(input: unknown): ActivePage | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const obj = input as Record<string, unknown>;
  const tabId = typeof obj.tabId === "string" ? obj.tabId.trim()
    : typeof obj.tab_id === "string" ? (obj.tab_id as string).trim()
    : typeof obj.id === "string" ? (obj.id as string).trim() : "";
  if (!tabId) return null;
  const rawTitle = typeof obj.title === "string" ? obj.title.trim() : "";
  const title = rawTitle || "未命名页面";
  const type = typeof obj.type === "string" ? obj.type.trim() : undefined;
  const url = typeof obj.url === "string" ? obj.url.trim() : undefined;
  const nodeId = typeof obj.nodeId === "string" ? obj.nodeId.trim()
    : typeof obj.node_id === "string" ? (obj.node_id as string).trim() : undefined;
  const htmlFile = typeof obj.htmlFile === "string" ? obj.htmlFile.trim()
    : typeof obj.html_file === "string" ? (obj.html_file as string).trim() : undefined;
  return {
    tabId,
    title: title.length > 100 ? `${title.slice(0, 97)}...` : title,
    ...(type ? { type } : {}),
    ...(url ? { url: url.length > 500 ? `${url.slice(0, 497)}...` : url } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(htmlFile ? { htmlFile } : {}),
  };
}

export async function buildAgentContext(
  userId: string,
  dataDir: string,
  selectedNodeId?: string | null,
  activePage?: ActivePage | null | unknown,
  currentContext?: CurrentUiContext | null,
): Promise<AgentContext> {
  const mapService = new MapService(dataDir);

  // 1. Read selected node
  const selected_node = await readSelectedNodeDetail(userId, dataDir, selectedNodeId);

  // 2. Compute map summary
  const mapSummary = await computeMapSummary(userId, mapService);

  // 3. Recent actions from actions.jsonl
  const recent_actions = await readRecentActions(userId, dataDir);

  // 4. Profile L1 summary (C2: failure → null placeholder, never blocks agent start)
  const profile_summary = await readProfileSummary(userId, mapService);

  // 5. 学习计划摘要（C3 懒加载：turn 起点恒 []，不读盘；
  // 续学/续查走 list_learning_plans / get_learning_plan 工具现读，C-S2 选路 4/4 已证不依赖常驻）。
  const plans_summary: LearningPlanSummary[] = [];

  // 6. 活跃页面（瞬时 UI 状态，非持久化；解析失败 -> null）
  // 始终经 normalizeActivePage 规范化（截断/容错/防御），不直接透传以免绕过校验
  const active_page = normalizeActivePage(activePage);

  // 7. 当前地图身份（V1 从清单解析；失败 -> null，提示词退化为旧行为）
  const map_info = await readMapInfo(userId, dataDir, mapSummary.subjects.length === 0);

  return { selected_node, recent_actions, map_summary: mapSummary, profile_summary, plans_summary, active_page, current_context: currentContext ?? null, map_info };
}

/**
 * 解析当前地图身份。
 *
 * V1 约定：dataDir 为 `<space>/maps` 时，清单在 `<space>/catalog.json`，
 * 目录键即 mapId。V1 判定走 paths.ts 的 homeMapIdForScope（与会话归属同口径）。
 * 只做最小形状校验（maps 数组 + id 命中 + name 为字符串），任何异常
 * 都返回 null——身份是增强上下文，绝不能崩 turn。
 *
 * V0（单图，无跨图歧义）刻意返回 null：提示词零变化，旧录制/基线不受影响。
 */
async function readMapInfo(
  dirKey: string,
  dataDir: string,
  isEmpty: boolean,
): Promise<MapInfo | null> {
  try {
    if (homeMapIdForScope(dataDir, dirKey) === null) return null;
    const raw = (await fse.readJson(path.join(path.dirname(path.resolve(dataDir)), "catalog.json"))) as {
      maps?: Array<{ id?: unknown; name?: unknown; root_label?: unknown }>;
    } | null;
    const maps = raw?.maps;
    if (!Array.isArray(maps)) return null;
    const entry = maps.find((m) => m?.id === dirKey);
    if (!entry || typeof entry.name !== "string" || entry.name.length === 0) return null;
    const rootLabel = typeof entry.root_label === "string" && entry.root_label.length > 0
      ? entry.root_label
      : entry.name;
    return { name: entry.name, id: dirKey, rootLabel, isEmpty };
  } catch (err) {
    // V1 清单读失败（缺失/损坏）：fail-open 退化为旧行为，但必须留痕可查。
    logWarn("context: map_info unavailable, prompt falls back to no map identity", {
      dirKey,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * 读取 profile L1 摘要（B2 + C2）。
 * 惰性：profile.json 已存在 → 直接投影后返回；不存在 → getProfile 内部触发一次 reconcile
 * 生成（先有树后有画像，首次构建会等待一次全量 reconcile）；读取失败 → 返回 null 占位不抛错。
 */
async function readProfileSummary(userId: string, mapService: MapService): Promise<ProfileSummary | null> {
  try {
    const profileService = new ProfileService(mapService);
    const profile = await profileService.getProfile(userId, { depth: 1 });
    return projectProfileSummary(profile);
  } catch (err) {
    logWarn("context: profile_summary unavailable", {
      userId,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** 从 depth1 投影结果中提取 L1 摘要（丢弃 knowledge_tree 以控制注入 token）。 */
function projectProfileSummary(profile: {
  student?: {
    level?: string;
    grade?: string;
    preferred_difficulty?: string;
    self_description?: string;
    effective_explanations?: string[];
    struggle_topics?: string[];
    common_mistakes?: string[];
  };
  inferred_student?: {
    level?: string;
    grade?: string;
    preferred_difficulty?: string;
    self_description?: string;
    inferred_at?: string;
  } | null;
  subjects?: Array<{
    name: string;
    stats?: { node_count?: number; learned_count?: number; weak_count?: number; quizzes?: number };
  }>;
}): ProfileSummary | null {
  if (!profile.subjects) return null;
  const cap = <T>(arr: T[] | undefined, n: number): T[] | undefined =>
    arr && arr.length > 0 ? arr.slice(0, n) : undefined;
  return {
    student: {
      ...(profile.student?.level ? { level: profile.student.level } : {}),
      ...(profile.student?.grade ? { grade: profile.student.grade } : {}),
      ...(profile.student?.preferred_difficulty ? { preferred_difficulty: profile.student.preferred_difficulty } : {}),
      ...(profile.student?.self_description ? { self_description: profile.student.self_description } : {}),
      ...(cap(profile.student?.effective_explanations, 5) ? { effective_explanations: cap(profile.student?.effective_explanations, 5) } : {}),
      ...(cap(profile.student?.struggle_topics, 5) ? { struggle_topics: cap(profile.student?.struggle_topics, 5) } : {}),
      ...(cap(profile.student?.common_mistakes, 5) ? { common_mistakes: cap(profile.student?.common_mistakes, 5) } : {}),
    },
    ...(profile.inferred_student
      ? {
          inferred_student: {
            ...(profile.inferred_student.level ? { level: profile.inferred_student.level } : {}),
            ...(profile.inferred_student.grade ? { grade: profile.inferred_student.grade } : {}),
            ...(profile.inferred_student.preferred_difficulty ? { preferred_difficulty: profile.inferred_student.preferred_difficulty } : {}),
            ...(profile.inferred_student.self_description ? { self_description: profile.inferred_student.self_description } : {}),
            ...(profile.inferred_student.inferred_at ? { inferred_at: profile.inferred_student.inferred_at } : {}),
          },
        }
      : {}),
    subjects: profile.subjects.map((s) => ({
      name: s.name,
      stats: {
        node_count: s.stats?.node_count ?? 0,
        learned_count: s.stats?.learned_count ?? 0,
        weak_count: s.stats?.weak_count ?? 0,
        quizzes: s.stats?.quizzes ?? 0,
      },
    })),
  };
}

export async function readSelectedNodeDetail(
  userId: string,
  dataDir: string,
  selectedNodeId?: string | null
): Promise<SelectedNode | null> {
  if (!selectedNodeId) return null;
  const mapService = new MapService(dataDir);
  try {
    const node = await mapService.readNode(userId, selectedNodeId);
    return {
      id: node.id,
      label: node.label,
      status: node.status,
      children: node.children,
      level: node.level,
      grade: node.grade,
      tags: node.tags,
      mastery: node.mastery,
      last_topic: node.last_topic,
      node_type: node.node_type,
      html_files: node.html_files,
    };
  } catch {
    return null;
  }
}

export async function refreshAgentContext(
  context: AgentContext,
  userId: string,
  dataDir: string,
  toolName?: string,
  updatedNodeIds?: string[],
  mapDirtyTools?: ReadonlySet<string>
): Promise<AgentContext> {
  // Tools that change the map tree structure — passed from agent-flow (derived from tool metadata)
  // Falls back to a hardcoded list if not provided (backward compat for tests)
  const effectiveDirtyTools = mapDirtyTools ?? new Set([
    "create_node", "update_status", "move_node", "delete_node",
    "create_link_node",
    "update_node", "merge_nodes", "combine_pages", "add_intermediate_node",
  ]);
  const shouldRefreshMap = toolName ? effectiveDirtyTools.has(toolName) : true;
  const shouldRefreshNode = context.selected_node &&
    updatedNodeIds?.includes(context.selected_node.id);

  // Map-dirty tools may have triggered a profile reconcile — refresh the L1 summary
  // Profile writable tools also mutate profile directly — must refresh even when not mapDirty
  const PROFILE_WRITE_TOOLS = new Set([
    "update_student_profile", "set_concept_mastery", "clear_concept_mastery",
  ]);
  const shouldRefreshProfile = shouldRefreshMap || (toolName ? PROFILE_WRITE_TOOLS.has(toolName) : false);
  const profile_summary = shouldRefreshProfile
    ? await readProfileSummary(userId, new MapService(dataDir))
    : context.profile_summary;

  // 学习计划写入后不再重读摘要（C3 懒加载：上下文恒 []，现读走 service；
  // LEARNING_WRITE_TOOLS 集合随之退役，mapDirty 语义不受影响）
  const plans_summary = context.plans_summary;

  const nextMapSummary = shouldRefreshMap
    ? await computeMapSummary(userId, new MapService(dataDir))
    : context.map_summary;
  // 地图身份 turn 内不变（切图 = 整页重载 = 新 turn），直接沿用；
  // 但 isEmpty 必须跟随 map_summary 刷新——否则本 turn 建了首个节点后，
  // 提示词会同时出现「空地图」和非空概览，自相矛盾。
  const nextMapInfo = context.map_info && shouldRefreshMap
    ? { ...context.map_info, isEmpty: nextMapSummary.subjects.length === 0 }
    : (context.map_info ?? null);
  return {
    selected_node: shouldRefreshNode
      ? await readSelectedNodeDetail(userId, dataDir, context.selected_node!.id)
      : context.selected_node,
    recent_actions: context.recent_actions,
    map_summary: nextMapSummary,
    profile_summary,
    plans_summary,
    // 活跃页面与当前界面上下文均为请求时刻的瞬时 UI 快照，不随地图脏刷新
    active_page: context.active_page,
    current_context: context.current_context ?? null,
    map_info: nextMapInfo,
  };
}

async function computeMapSummary(
  userId: string,
  mapService: MapService
): Promise<MapSummary> {
  try {
    const fullMap = await mapService.readFullMap(userId);
    const subjects: MapSubjectSummary[] = [];

    for (const child of fullMap.children) {
      const node = fullMap.nodes[child.id];
      if (!node) continue;

      const status_count = { unvisited: 0, mastered: 0, need_review: 0 };

      // Count direct children statuses
      for (const childId of node.children) {
        const childNode = fullMap.nodes[childId];
        if (childNode) {
          const s = childNode.status as keyof typeof status_count;
          if (s in status_count) {
            status_count[s]++;
          }
        }
      }

      subjects.push({
        id: node.id,
        label: node.label,
        total_children: node.children.length,
        status_count,
      });
    }

    return { subjects };
  } catch {
    return { subjects: [] };
  }
}

export function buildSystemPrompt(
  context: AgentContext,
  introGenerationMode?: "simple" | "single-file",
  reviewAnimationMode?: "off" | "auto" | "always",
  pageGenerationStyle?: "diagram" | "animation",
  /**
   * S5 常驻块（`renderAlwaysSection` 产物，turn 快照）。拼在 BASE 之后、动态上下文之前：
   * 前缀缓存是前缀命中，放动态段后面等于永远蹭不到缓存。缺席/空串 ⇒ 与旧字节逐字一致。
   */
  alwaysSection?: string,
): string {
  // Phase6：旧 guidedLearning 开关已删，恒走 Skill 路基底。学习请求处理走
  // run2-learning（manifest + instructions + 懒加载学习工具），不再条件注入准则区块。
  // T11（甲方案，D-M13-2）：条件段（SIMPLE/SINGLE_INTRO_PROMPT、介绍页要求段、always 块）
  // 已搬进 html-authoring 的 runNSystemVariants，run1 只剩激活协议（消除"三步做完"与"禁建页"的
  // 指令冲突）。buildSystemPrompt 只拼 base + 当前上下文；runN 段由 agent-flow 在
  // buildNextRunSystem 之后按 SkillRunEnv 追加（见 resolveRunNVariants）。
  // 三个入参保留签名兼容（S2 基线改调 buildSystemPrompt 时传缺省 env；T11 过渡期旧调用方仍可传）。
  void introGenerationMode;
  void reviewAnimationMode;
  void pageGenerationStyle;
  let prompt = BASE_SYSTEM_PROMPT;
  // S5：常驻块紧跟 BASE（半稳定），动态上下文在其后。空 ⇒ 下两行与旧拼装逐字节一致。
  if (alwaysSection) prompt += `\n\n${alwaysSection}`;

  prompt += "\n\n## 当前上下文\n";

  // 当前地图身份（V1）：必须放在动态段最前面——这是 Agent 理解「在哪干活」的前提。
  // 缺席（V0/解析失败）时整段省略，与旧字节逐字一致。
  // 防御 `?? null`：部分历史测试字面量缺该字段（tsx 不做类型检查），运行时按缺席处理。
  const mapInfo = context.map_info ?? null;
  if (mapInfo) {
    prompt += `**当前知识地图**：${mapInfo.name}\n`;
    if (mapInfo.isEmpty) {
      prompt += `> 这张图现在是空地图（没有任何节点）。用户让你在这张图里建什么就直接建，不要先搜索已有节点，也不要让用户切换地图——用户已经在这张图里了。\n`;
    }
  }

  // Selected node
  if (context.selected_node) {
    prompt += `**用户选中的节点**：${context.selected_node.label} (${context.selected_node.id})，状态：${context.selected_node.status}`;
    if (context.selected_node.level && context.selected_node.level !== "general") {
      prompt += `，学段：${context.selected_node.level}`;
    }
    if (context.selected_node.grade) {
      prompt += `，年级：${context.selected_node.grade}`;
    }
    if (context.selected_node.mastery) {
      prompt += `，学习程度：${context.selected_node.mastery}`;
    }
    if (context.selected_node.last_topic) {
      prompt += `，最近学习：${context.selected_node.last_topic}`;
    }
    if (context.selected_node.tags && context.selected_node.tags.length > 0) {
      prompt += `，标签：${context.selected_node.tags.join(", ")}`;
    }
    if (context.selected_node.node_type && context.selected_node.node_type !== "knowledge") {
      prompt += `，类型：${context.selected_node.node_type}`;
    }
    if (context.selected_node.html_files && context.selected_node.html_files.length > 0) {
      prompt += `，页面文件：${context.selected_node.html_files.join(", ")}`;
    }
    if (context.selected_node.children.length > 0) {
      prompt += `，子节点：${context.selected_node.children.join(", ")}`;
    }
    if (context.selected_node.children.length >= 10) {
      prompt += `\n⚠️ 该节点有${context.selected_node.children.length}个子节点，建议用merge_nodes或add_intermediate_node进行整理。`;
    }
    prompt += "\n";
  } else {
    prompt += `**用户未选中任何节点**\n`;
  }

  // 当前界面上下文（三槽）由每条用户消息前的【当前界面上下文】块提供；存在时不再输出旧的单页
  // 「用户当前浏览的页面」段，避免两套页面来源冲突；旧客户端/旧测试无 current_context 时保持原行为。
  if (!context.current_context) {
    // Active page (single active tab snapshot, after selected_node so LLM sees both)
    if (!context.active_page) {
      prompt += `**用户当前浏览的页面**：未指定\n`;
    } else if (context.active_page.tabId === "map" || context.active_page.type === "map") {
      prompt += `**用户当前浏览的页面**：知识地图\n`;
    } else {
      const p = context.active_page;
      const typeLabel: Record<string, string> = {
        page: "学习页面",
        help: "帮助手册",
        wrongbook: "错题本",
        preview: "历史预览",
      };
      // type 已在 normalizeActivePage 阶段 trim，大小写敏感校验：未知类型回退为通用“页面”
      const label = typeLabel[p.type ?? ""] ?? "页面";
      // title already truncated in normalizeActivePage, but defend again
      const title = p.title && p.title.trim() ? p.title : "未命名页面";
      let detail = "";
      if (p.type === "page") {
        const bits: string[] = [];
        if (p.nodeId) bits.push(`节点 ${p.nodeId}`);
        if (p.htmlFile) bits.push(`文件 ${p.htmlFile}`);
        else if (p.url) {
          // fallback parse from url if htmlFile missing — tolerate query/hash suffixes
          const m = p.url.match(/\/api\/pages\/[^/]+\/([^/]+)\/(?:viz\/)?([^/?#]+)(?:[?#].*)?$/);
          if (m) {
            if (!p.nodeId) bits.push(`节点 ${m[1]}`);
            bits.push(`文件 ${m[2]}`);
          } else {
            bits.push(p.url);
          }
        }
        if (bits.length) detail = `（${bits.join("，")}）`;
      } else if (p.type === "wrongbook") {
        if (p.nodeId) detail = `（节点 ${p.nodeId}）`;
        else if (p.url) detail = `（${p.url}）`;
      } else if (p.type === "help" || p.type === "preview") {
        if (p.url) detail = `（${p.url}）`;
      } else {
        // unknown type: show url if available
        if (p.url) detail = `（${p.url}）`;
        else if (p.nodeId) detail = `（节点 ${p.nodeId}）`;
      }
      prompt += `**用户当前浏览的页面**：${label}：${title}${detail}\n`;
    }
  } else {
    prompt += `${CURRENT_CONTEXT_USAGE_RULES}\n`;
  }

  // Map summary
  if (context.map_summary.subjects.length > 0) {
    prompt += "\n**知识地图概览**：\n";
    for (const s of context.map_summary.subjects) {
      prompt += `- ${s.label}：${s.total_children}个子节点`;
      const parts: string[] = [];
      if (s.status_count.mastered > 0) parts.push(`已掌握${s.status_count.mastered}`);
      if (s.status_count.need_review > 0) parts.push(`待复习${s.status_count.need_review}`);
      if (s.status_count.unvisited > 0) parts.push(`未访问${s.status_count.unvisited}`);
      if (parts.length > 0) prompt += `（${parts.join("，")}）`;
      prompt += "\n";
    }
  }

  // Profile summary (L1) — 学生画像常驻注入（user 权威 > inferred，HTML 生成据此个性化）
  if (context.profile_summary) {
    const parts: string[] = [];
    const st = context.profile_summary.student;
    const inf = context.profile_summary.inferred_student;
    const levelLabels: Record<string, string> = {
      primary: "小学",
      middle: "初中",
      high: "高中",
      college: "大学",
      general: "通识",
    };
    const displayLevel = st.level ?? inf?.level;
    const displayGrade = st.grade ?? inf?.grade;
    const displayDiff = st.preferred_difficulty ?? inf?.preferred_difficulty;
    const displayDesc = st.self_description ?? inf?.self_description;
    const isInferred = (field: "level" | "grade" | "preferred_difficulty" | "self_description"): boolean => {
      if (field === "level") return !st.level && !!inf?.level;
      if (field === "grade") return !st.grade && !!inf?.grade;
      if (field === "preferred_difficulty") return !st.preferred_difficulty && !!inf?.preferred_difficulty;
      return !st.self_description && !!inf?.self_description;
    };
    if (displayLevel && levelLabels[displayLevel]) parts.push(`学段：${levelLabels[displayLevel]}${isInferred("level") ? "（AI推断）" : ""}`);
    if (displayGrade) parts.push(`年级：${displayGrade}${isInferred("grade") ? "（AI推断）" : ""}`);
    if (displayDiff) parts.push(`偏好难度：${displayDiff}${isInferred("preferred_difficulty") ? "（AI推断）" : ""}`);
    if (displayDesc) parts.push(`自我描述：${displayDesc}${isInferred("self_description") ? "（AI推断）" : ""}`);
    if (st.effective_explanations && st.effective_explanations.length > 0) parts.push(`有效解释：${st.effective_explanations.join("、")}`);
    if (st.struggle_topics && st.struggle_topics.length > 0) parts.push(`卡点：${st.struggle_topics.join("、")}`);
    if (st.common_mistakes && st.common_mistakes.length > 0) parts.push(`常错：${st.common_mistakes.join("、")}`);
    if (context.profile_summary.subjects.length > 0) {
      const subjectParts = context.profile_summary.subjects.map((s) => {
        const bits: string[] = [];
        if (s.stats.learned_count > 0) bits.push(`已学${s.stats.learned_count}`);
        if (s.stats.weak_count > 0) bits.push(`薄弱${s.stats.weak_count}`);
        if (s.stats.quizzes > 0) bits.push(`测验${s.stats.quizzes}次`);
        return bits.length > 0 ? `${s.name}（${bits.join("，")}）` : s.name;
      });
      parts.push(`学科：${subjectParts.join("，")}`);
    }
    if (parts.length > 0) {
      prompt += `\n**学生画像**：${parts.join("；")}\n`;
      prompt += `> 请根据以上学生画像个性化你的教学：难度、举例、语速与HTML页面内容需贴合该学生的年级与自我描述。\n`;
      prompt += `> 如需更细画像（学科主题掌握度/证据/override），可用 get_profile(depth=2 或 3, subject, topic) 按需查询。\n`;
      prompt += `> 每完成一次有实质进展的教学/练习/测验后，评估是否需更新画像：学生信息变化用 update_student_profile，知识点掌握度变化用 set_concept_mastery（reason 可选，一句话证据）/ clear_concept_mastery 回退；无进展不调，不要每轮重复写入。\n`;
    }
  }

  // 区分点 2（C3 已删除）：进行中学习计划常驻段退役。续学对接走
  // list_learning_plans / get_learning_plan 工具现读（LEARNING_SKILL 续学节）；
  // LearningPlanPanel 路由直查 LearningPlanService，不受影响。

  prompt += ASK_USER_PROMPT;

  // Recent actions
  if (context.recent_actions.length > 0) {
    prompt += "\n**用户最近操作**：\n";
    for (const a of context.recent_actions.slice(-5)) {
      const time = new Date(a.ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
      prompt += `- [${time}] ${a.detail}\n`;
    }
  }

  return prompt;
}
