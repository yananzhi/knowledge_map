/**
 * knowledge-tools.ts — 内置依赖树查询工具（LLM 用）。
 *
 * 两个工具：
 *   get_learning_prerequisites — 查「学 X 之前必须先掌握什么」（递归前置闭包）
 *   search_knowledge           — 按名字/ID 在内置依赖树里找节点（消歧用）
 *
 * 设计要点（用户明确要求）：
 *   - **前置必须由本工具给出，禁止 LLM 自行推测**。工具返回确定性结果；
 *     查不到就如实说"内置依赖树里没有这个知识点/没有已登记的前置"，
 *     不要让模型顺手编一条。
 *   - 只读 + silent（与 search_content 同形）：不进 SSE 卡片、不触发刷新。
 *   - userId 不进 args（防 confused deputy）；数据是**随包发布的内置只读数据**。
 */

import {
  loadBuiltinKnowledge,
  collectPrerequisites,
  findKnowledgeNodes,
  type BuiltinKnowledgeGraph,
} from "../../services/builtin-knowledge-service.js";
import {
  getLearningPrerequisitesInputSchema,
  getLearningPrerequisitesArgsSchema,
  searchKnowledgeInputSchema,
  searchKnowledgeArgsSchema,
} from "../tools-schemas.js";
import type { ToolContext } from "./context.js";
import type { AgentToolDef, ToolResult } from "./types.js";

/** 单次返回的前置条数上限（防撑爆上下文）。 */
const MAX_PREREQ_ITEMS = 60;
/** search_knowledge 返回的候选上限。 */
const MAX_CANDIDATES = 15;

function err(display: string): ToolResult {
  return { success: false, result: "error", display };
}

/** 依赖树不可用时的统一降级文案（数据文件缺失：让模型自己推断，但要说明依据缺失）。 */
const NO_GRAPH_MSG =
  "内置依赖树不可用（数据文件缺失）。请如实告知用户查不到官方前置依据，**再按你自己的判断给出前置知识**，并说明这是推断、非依赖树结论。";

export function makeKnowledgeTools(_ctx: ToolContext): Record<string, AgentToolDef> {
  /** 工具内共享一次加载（带进程内缓存，重复调用零成本）。 */
  const getGraph = (): Promise<BuiltinKnowledgeGraph | null> => loadBuiltinKnowledge();

  return {
    get_learning_prerequisites: {
      description:
        "查询「学某个知识点之前必须先掌握哪些知识」——前置关系由内置依赖树给出，是确定性事实。" +
        "**只要用户的话里出现前置/基础/先学什么/从哪补/能不能学/学习顺序，你的第一个动作就是调用本工具**" +
        "（在回复用户之前、在建页面之前）。" +
        "**严禁先自己猜一套前置再去问用户**——你猜的可能不对，内置依赖树才是权威。" +
        "返回分两类关系：**必须先学**（required，不会它学不会目标）与" +
        "**建议一起学**（helpful，不必提前学完，但两者关系密切、同期理解效果更好，" +
        "如「函数」与「平面直角坐标系」）；两类都要转达给学生，后者别当成可忽略。" +
        "depth=1 是直接关系、depth≥2 是更基础的间接前置。" +
        "回复用户时以本工具返回的清单为准，并说明依据是内置依赖树。" +
        "若返回「无已登记前置」，说明它是内置依赖树里的基础节点（可直接教），不要因此编造前置。" +
        "若查到的前置里还有学生没学过的概念，可对那个概念再次调用本工具递归展开。",
      inputSchema: getLearningPrerequisitesInputSchema,
      readOnly: true,
      // 不用 silent：查前置是**用户可见的有意义动作**（用户想知道"依据什么说这些是前置"），
      // 且 silent 工具不发 tool_call_start/end ⇒ 端到端用例与 UI 都观测不到它是否被调用。
      // 实测教训：silent 时用例只能看到 ask_user，误判成"模型没调工具"。
      silent: false,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = getLearningPrerequisitesArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return err(`参数校验失败: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
        }
        const { concept, depth, include_helpful } = parsed.data;
        const graph = await getGraph();
        if (!graph) return err(NO_GRAPH_MSG);

        const startedAt = Date.now();
        // 先用名字/ID 定位。
        const found = findKnowledgeNodes(graph, concept);

        // 多义：**不能只回候选就完事**。实测「集合」「函数」「分数」等口语说法 10/14 都会命中
        // 多义，若此时不返回任何前置，模型手里没东西可用，只能回退去问用户（ask_user）——
        // 那就违背了"前置必须由工具查出来"的初衷（真实用例 94-101 曾因此 7/8 失败）。
        // 正确做法：**照常返回合并后的前置**（并标注每个前置来自哪个候选节点），
        // 同时给出候选清单让模型/用户按需收窄；只有当确实没解析出任何可用信息时才报错。
        if (!found.exact && found.candidates.length > 0) {
          const candidates = found.candidates.map((c) => ({
            id: c.id,
            name: c.name,
            type: c.type,
            level: c.level ?? null,
          }));
          // 合并各候选的前置（按 id 去重，保留最浅的 depth；标注 via 是哪个候选带来的）
          type Merged = { id: string; name: string; depth: number; type: "required" | "helpful"; via: string; from_candidate: string };
          const merged = new Map<string, Merged>();
          for (const c of found.candidates) {
            const hits = collectPrerequisites(graph, c.id, {
              depth: depth ?? 3,
              includeHelpful: include_helpful ?? false,
            });
            for (const h of hits) {
              const prev = merged.get(h.id);
              if (!prev || h.depth < prev.depth) {
                merged.set(h.id, { ...h, from_candidate: c.name });
              }
            }
          }
          const list = [...merged.values()].sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id)).slice(0, MAX_PREREQ_ITEMS);
          if (list.length > 0) {
            return {
              success: true,
              result: "success",
              display:
                `「${concept}」在内置依赖树里对应多个知识点（${candidates.map((c) => c.name).join("、")}），` +
                `已合并它们的前置共 ${list.length} 条：${list.map((h) => h.name).join("、")}。` +
                `若要精确到某一个，请用其中一个名字重查；**以下前置均来自内置依赖树，不要自行增删**。`,
              data: {
                ambiguous: true,
                candidates,
                merged_from: candidates.length,
                total: list.length,
                prerequisites: list.map((h) => ({
                  id: h.id,
                  name: h.name,
                  depth: h.depth,
                  type: h.type,
                  via: h.via,
                  from_candidate: h.from_candidate,
                })),
              },
              duration_ms: Date.now() - startedAt,
            };
          }
          // 候选都存在但都没有前置（罕见）：给出候选并说明"均为基础节点"
          return {
            success: true,
            result: "success",
            display:
              `「${concept}」对应多个知识点（${candidates.map((c) => c.name).join("、")}），它们都没有已登记的前置（属基础节点）。` +
              `不要为它们编造前置。`,
            data: { ambiguous: true, candidates, total: 0, prerequisites: [] },
            duration_ms: Date.now() - startedAt,
          };
        }
        if (!found.exact) {
          return err(
            `内置依赖树里没有「${concept}」（未收录该知识点）。**先如实告知用户"内置依赖树暂未收录"**，` +
              `然后按你自己的判断给出前置知识并继续推进——但要说清这是你的推断、不是依赖树的结论。` +
              `可先用 search_knowledge 换个说法找一遍，确认确实没有。`,
          );
        }

        const node = found.exact;
        const hits = collectPrerequisites(graph, node.id, {
          depth: depth ?? 3,
          // 默认带上 helpful（"建议一起学"）——它是有用的教学信息，不该默认丢掉
          includeHelpful: include_helpful ?? true,
        }).slice(0, MAX_PREREQ_ITEMS);

        const file = graph.fileOf.get(node.id) ?? "";
        const base = {
          concept: { id: node.id, name: node.name, type: node.type, level: node.level ?? null, domain: node.domain ?? null },
          source_file: file,
        };
        if (hits.length === 0) {
          return {
            success: true,
            result: "success",
            display:
              `「${node.name}」在内置依赖树里**没有已登记的前置**（它是该知识体系的基础节点）。` +
              `不要为它编造前置，可直接开始教学。`,
            data: { ...base, prerequisites: [], total: 0 },
            duration_ms: Date.now() - startedAt,
          };
        }
        const direct = hits.filter((h) => h.depth === 1);
        // 两类关系分开表述：required = 必须先学；helpful = 建议一起学（相互印证）。
        const directRequired = direct.filter((h) => h.type === "required");
        const directHelpful = direct.filter((h) => h.type === "helpful");
        const indirect = hits.filter((h) => h.depth > 1);
        const parts = [
          `「${node.name}」共 ${hits.length} 条关系（${direct.length} 条直接）`,
          `【必须先学】${directRequired.map((h) => h.name).join("、") || "无"}`,
        ];
        if (directHelpful.length > 0) {
          parts.push(
            `【建议一起学】${directHelpful.map((h) => h.name).join("、")}` +
              `（不必提前学完，但两者关系密切，同期放在一起理解效果更好）`,
          );
        }
        parts.push(`【更基础的间接前置】${indirect.map((h) => h.name).join("、") || "无"}`);
        return {
          success: true,
          result: "success",
          display: parts.join("；"),
          data: {
            ...base,
            total: hits.length,
            direct_required: directRequired.map((h) => h.name),
            direct_helpful: directHelpful.map((h) => h.name),
            prerequisites: hits.map((h) => ({
              id: h.id,
              name: h.name,
              depth: h.depth,
              type: h.type,
              via: h.via,
            })),
          },
          duration_ms: Date.now() - startedAt,
        };
      },
    },

    search_knowledge: {
      description:
        "在内置依赖树里按名称或 ID 找知识点（用于消歧、或确认某知识点是否有登记）。" +
        "查到后用 get_learning_prerequisites 拿它的前置。" +
        "只覆盖内置依赖树包含的学科（数学等）；查不到就说没有，不要编。",
      inputSchema: searchKnowledgeInputSchema,
      readOnly: true,
      silent: false,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = searchKnowledgeArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return err(`参数校验失败: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
        }
        const graph = await getGraph();
        if (!graph) return err(NO_GRAPH_MSG);
        const startedAt = Date.now();
        const found = findKnowledgeNodes(graph, parsed.data.query);
        const list = found.exact ? [found.exact] : found.candidates;
        if (list.length === 0) {
          return {
            success: true,
            result: "success",
            display: `内置依赖树里没有匹配「${parsed.data.query}」的知识点。`,
            data: { matches: [], total: 0 },
            duration_ms: Date.now() - startedAt,
          };
        }
        const matches = list.slice(0, MAX_CANDIDATES).map((n) => ({
          id: n.id,
          name: n.name,
          type: n.type,
          level: n.level ?? null,
          file: graph.fileOf.get(n.id) ?? null,
        }));
        return {
          success: true,
          result: "success",
          display: `找到 ${matches.length} 个：${matches.map((m) => `${m.name}(${m.id})`).join("、")}`,
          data: { matches, total: matches.length },
          duration_ms: Date.now() - startedAt,
        };
      },
    },
  };
}
