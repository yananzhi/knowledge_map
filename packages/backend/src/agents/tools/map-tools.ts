/**
 * Map CRUD tools — create / update / move / merge / delete nodes, etc.
 *
 * Every tool's execute closure reads from `ctx: ToolContext` instead of
 * capturing individual parameters from `createAgentTools`'s scope.
 */

import { z } from "zod";
import fse from "fs-extra";
import path from "node:path";
import { jsonSchema } from "ai";
import {
  MapService,
  HasReferrersError,
  findHtmlFiles,
  findPrimaryHtmlFile,
  resolveHtmlWriteTarget,
  describeHtmlWriteOutcome,
} from "../../services/map-service.js";
import { deleteNodeWithOperation } from "../../services/map/node-delete-operation.js";
import type { HtmlWriteTarget } from "../../services/map-service.js";
import { isValidNodeId, isValidHtmlFilename, normalizeHtmlFileName } from "../path-guard.js";
import { isValidTransition, isLinkNode, CURRENT_DATA_VERSION, KnowledgeNodeSchema, type KnowledgeNode } from "@knowledge-world/shared";
import { tryDeriveSemanticId } from "../../services/node-id-utils.js";
import { guardConfig } from "../guard-config.js";
import { buildHtmlDocument, buildIntroPageWithViz } from "../html-templates.js";
import { readHtmlBodyFromDisk } from "../html-io.js";
import { logWarn } from "../../services/logger.js";
import { PAGE_ANSWER_ANALYSIS_TOOL_HINT } from "../answer-analysis-spec.js";
import { isQuizNode, validateQuizBodyHtml, describeQuizContractViolation } from "../sub-agent/quiz-guard.js";
import { reconcileProfileAwait, reconcileProfileFireAndForget } from "./utils.js";
import { recordNodeObservation, requireNodeObservation } from "./node-observation.js";
import {
  createNodeInputSchema,
  createNodeArgsSchema,
  updateMasteryInputSchema,
  updateMasteryArgsSchema,
  updateStatusInputSchema,
  updateStatusArgsSchema,
  searchNodesInputSchema,
  searchNodesArgsSchema,
  moveNodeInputSchema,
  moveNodeArgsSchema,
  addRelationInputSchema,
  addRelationArgsSchema,
  deleteNodeInputSchema,
  deleteNodeArgsSchema,
  createLinkNodeInputSchema,
  createLinkNodeArgsSchema,
  updateNodeInputSchema,
  updateNodeArgsSchema,
} from "../tools-schemas.js";
import type { ToolContext } from "./context.js";
import type { ToolResult, AgentToolDef } from "./types.js";
import { planMerge } from "./map-merge.js";

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * B-2（2026-09-21）：combine_pages 形状② —— 节点内多页合一。
 *
 * 把 `node_id` 节点现有的 N 个顶层页面合成为一页 `{node_id}.html`（规范名 ⇒ 写后即显示页），
 * 旧页移入 `archive/`（经 `archiveHtmlFiles`，可恢复）。`html_filename` 显式传时按命名归一；
 * 归档旧页不改变显示页（新页已是规范名），故用默认 `allowBindingChange` 即可。
 */
async function executeCombinePagesInNode(
  mapService: MapService,
  dataDir: string,
  userId: string,
  ctx: ToolContext,
  args: { node_id: string; html: string; html_filename?: string },
): Promise<ToolResult> {
  try {
    const node = await mapService.readNode(userId, args.node_id).catch(() => null);
    if (!node) {
      return { success: false, result: "error", display: `节点「${args.node_id}」不存在` };
    }
    const nodeDir = path.join(dataDir, userId, "nodes", args.node_id);
    const topFiles = await findHtmlFiles(nodeDir);
    if (topFiles.length < 2) {
      return { success: false, result: "error", display: `节点「${args.node_id}」当前只有 ${topFiles.length} 个页面，不需要合页（节点内合一只用于多页节点）` };
    }
    const filename = normalizeHtmlFileName(args.html_filename, args.node_id);
    const htmlContent = buildHtmlDocument(node.label, args.html, args.node_id, filename);
    // Atomic write of the merged page + archive of stale pages (one transaction).
    const combined = await mapService.combineNodePages(
      userId,
      args.node_id,
      filename,
      htmlContent,
    );
    const archived = combined.archived;
    reconcileProfileFireAndForget(ctx.profileService, userId, "combine_pages");
    return {
      success: true,
      result: "success",
      display: `已把「${node.label}」的 ${topFiles.length} 个页面合成为一页（${filename}）；旧页已归档：${archived.join("、") || "无"}（可恢复），用户只看到合一后的页面`,
      updated_nodes: [args.node_id],
    };
  } catch (err) {
    return { success: false, result: "error", display: `节点内合页失败: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function makeMapTools(ctx: ToolContext): Record<string, AgentToolDef> {
  const { userId, dataDir, mapService, introGenerationMode } = ctx;

  // 合并联动：源节点 id 进回收站后，学习计划里存的旧直链跟到合并节点上
  // （内容还在——复制/整合进了合并节点，链接就跟过去，不断链）。
  // best-effort：失败只记日志，不阻塞合并成功（与 delete_node 的 detach 同模式）。
  const remapPlanLinksToMerged = async (
    sourceIds: readonly string[],
    mergedId: string,
    toolName: string,
  ): Promise<string> => {
    try {
      const result = await ctx.learningPlanService?.remapNodeIds(
        userId,
        Object.fromEntries(sourceIds.map((id) => [id, mergedId])),
      );
      if (result && result.remappedCount > 0) {
        return `；学习计划中 ${result.remappedCount} 处引用已跟随到合并后节点`;
      }
    } catch (err) {
      logWarn(`${toolName}: remap plan links failed`, {
        userId,
        merged_node_id: mergedId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
    return "";
  };

  return {
    // ========================================================================
    // 1. create_node
    // ========================================================================
    create_node: {
      description: "在知识地图中创建新的知识节点。" + PAGE_ANSWER_ANALYSIS_TOOL_HINT + "当用户想学习新知识点、添加新科目、或需要生成练习/教程/测验时使用。**纯引用场景不要用本工具**：如果只是引用已存在的知识点（指路卡/引用卡/前置引用，内容已在别处讲过、这里不重复讲），不要传 html，用 create_link_node 建软链接。若需生成HTML学习页面，同时传入html参数。html 叙述文本须遵守系统提示词语言守则：除英文学习内容/专业术语/数学变量/代码原文外禁用英文单词（如 where→哪里，case→例子），混用会被系统拦截。parent_id 学科归属（跨学科会被系统拒绝）：先判新节点学科再定父节点——用户选中节点且同属一学科可放其下；属不同学科禁止放其下并建议正确位置；归属不明或可跨学科（如概率/环保/光）必须先调 ask_user 让用户点选学科。学科归属：math数学（运算/方程/几何/概率/统计/代数/分数/小数）、chinese语文（字词/阅读/写作/古诗文/语法/拼音/汉字）、english英语（单词/语法/阅读/听力/口语）、science科学（物理/化学/生物/地理/天文）、general通识（生活常识/思维训练/时间管理）、profession专业（编程/设计/职业技能）。若本次传入html生成了学习页面，在最终回复末尾用`[页面标题](工具结果中的link)`给出可点击链接（link照抄工具结果，不要改写URL），每个页面一行。",
      inputSchema: createNodeInputSchema,
      mapDirty: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = createNodeArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        try {
          // Reject system-managed node types that must not be created via LLM
          const SYSTEM_MANAGED_NODE_TYPES: ReadonlySet<string> = new Set(["page:wrongbook"]);
          const effectiveNodeType = args.node_type ?? "knowledge";
          if (SYSTEM_MANAGED_NODE_TYPES.has(effectiveNodeType)) {
            return { success: false, result: "error", display: `node_type「${effectiveNodeType}」由系统自动创建，不允许通过此工具生成` };
          }

          // Validate node_id format
          if (!isValidNodeId(args.node_id)) {
            return { success: false, result: "error", display: "节点ID格式错误", detail: `正确格式如 math、math-fraction、grade4-vocab，只能小写字母和连字符，每段可含数字但必须字母开头。收到: "${args.node_id}"` };
          }

          // Check parent exists
          const parentId = args.parent_id || "root";
          if (parentId !== "root") {
            try {
              await mapService.readNode(userId, parentId);
            } catch {
              return { success: false, result: "error", display: `父节点「${parentId}」不存在` };
            }
          }

          // Check node_id not duplicate
          try {
            await mapService.readNode(userId, args.node_id);
            return { success: false, result: "error", display: `节点「${args.node_id}」已存在` };
          } catch (err) {
            // expected: node does not exist yet, proceed to create
            logWarn("tools: create_node duplicate check — node does not exist (expected)", { userId, node_id: args.node_id, err: err instanceof Error ? err.message : String(err) });
          }

          // Check total node count limit (global map-level, not per-session)
          const currentMap = await mapService.readFullMap(userId);
          const currentNodeCount = Object.keys(currentMap.nodes).length;
          if (currentNodeCount >= guardConfig.nodeLimits.maxNodeCount) {
            return {
              success: false,
              result: "error",
              display: `知识地图已有 ${currentNodeCount} 个节点，超过上限 ${guardConfig.nodeLimits.maxNodeCount}，无法继续创建。请删除不需要的节点后再试。`,
            };
          }

          // Check total page count limit when creating a page (node with html)
          if (args.html) {
            const currentPageCount = Object.values(currentMap.nodes)
              .filter(n => n.html_files.length > 0).length;
            if (currentPageCount >= guardConfig.nodeLimits.maxPageCount) {
              return {
                success: false,
                result: "error",
                display: `知识地图已有 ${currentPageCount} 个页面，超过上限 ${guardConfig.nodeLimits.maxPageCount}，无法继续创建页面。请删除不需要的页面后再试。`,
              };
            }
          }

          // 题页结构契约（线上练习页事故）：page:quiz/page:exercise 正文必须含 data-q-id，
          // 否则框架收集不到答案、持久化与评估通道静默失效。写盘前拒绝，模型按指引自救。
          if (args.html && isQuizNode(effectiveNodeType)) {
            const validation = validateQuizBodyHtml(args.html);
            if (!validation.ok) {
              return { success: false, result: "error", display: describeQuizContractViolation(validation) };
            }
          }

          // Create node via MapService
          await mapService.addNode(userId, parentId, {
            id: args.node_id,
            label: args.node_label,
            parent: parentId === "root" ? undefined : parentId,
            status: "unvisited",
            children: [],
            relations: [],
            level: args.level ?? "general",
            grade: args.grade ?? undefined,
            tags: args.tags ?? [],
            node_type: effectiveNodeType,
            html_files: args.html ? [normalizeHtmlFileName(args.html_filename, args.node_id)] : [],
            _version: CURRENT_DATA_VERSION,
          });

          // Write HTML if provided — do NOT delete existing files
          let htmlLink: string | undefined;
          if (args.html) {
            const filename = normalizeHtmlFileName(args.html_filename, args.node_id);
            const htmlContent = buildHtmlDocument(args.node_label, args.html, args.node_id, filename);
            await mapService.addHtmlFile(userId, args.node_id, filename, htmlContent);
            htmlLink = `/api/pages/${userId}/${args.node_id}/${filename}`;
          }

          // Check if parent has too many children (warning, not blocking)
          let childCountWarning: string | undefined;
          if (parentId !== "root") {
            try {
              const parent = await mapService.readNode(userId, parentId);
              if (parent.children.length >= 10) {
                childCountWarning = `⚠️ 该节点已有${parent.children.length}个子节点，建议用merge_nodes合并或add_intermediate_node创建中间层级。`;
              }
            } catch (err) {
              // skip child count warning if parent read fails
              logWarn("tools: create_node parent child-count check skipped", { userId, parentId, err: err instanceof Error ? err.message : String(err) });
            }
          }

          // V15 前置自动建 link（best-effort，深度 1 止，单个失败不回滚整单）：
          // 命中已存在真节点 → 建软链接挂为本节点子节点；未命中 → 英文名新建普通节点，中文名派生不出合法 id 则跳过。
          const prereqLinked: string[] = [];
          const prereqCreated: string[] = [];
          const prereqSkipped: string[] = [];
          if (args.prerequisite_names && args.prerequisite_names.length > 0) {
            try {
              const searchMap = await mapService.readFullMap(userId);
              const existingIds = new Set(Object.keys(searchMap.nodes));
              const findTarget = (name: string): { id: string; label: string } | null => {
                const reals = Object.entries(searchMap.nodes).filter(([, n]) => !isLinkNode(n));
                const exact = reals.find(([, n]) => n.label === name);
                if (exact) return { id: exact[0], label: exact[1].label };
                const fuzzy = reals.find(([, n]) => n.label.includes(name) || name.includes(n.label));
                return fuzzy ? { id: fuzzy[0], label: fuzzy[1].label } : null;
              };
              for (const rawName of args.prerequisite_names.slice(0, 10)) {
                const name = rawName.trim();
                if (!name) continue;
                try {
                  const hit = findTarget(name);
                  if (hit && hit.id !== args.node_id) {
                    const { linkId } = await mapService.addLinkNode(userId, args.node_id, {
                      label: hit.label,
                      link_target: hit.id,
                    });
                    prereqLinked.push(linkId);
                    existingIds.add(linkId);
                  } else if (!hit) {
                    const derived = tryDeriveSemanticId(name, existingIds);
                    if (!derived) {
                      prereqSkipped.push(name);
                      continue;
                    }
                    await mapService.addNode(userId, args.node_id, {
                      id: derived,
                      label: name,
                      parent: args.node_id,
                      status: "unvisited",
                      children: [],
                      relations: [],
                      level: "general",
                      tags: [],
                      node_type: "knowledge",
                      html_files: [],
                      _version: CURRENT_DATA_VERSION,
                    });
                    prereqCreated.push(derived);
                    existingIds.add(derived);
                  } else {
                    prereqSkipped.push(name);
                  }
                } catch (err) {
                  logWarn("tools: create_node prerequisite best-effort failed for one name", { userId, name, err: err instanceof Error ? err.message : String(err) });
                  prereqSkipped.push(name);
                }
              }
            } catch (err) {
              logWarn("tools: create_node prerequisite pass failed (best-effort, node kept)", { userId, node_id: args.node_id, err: err instanceof Error ? err.message : String(err) });
            }
          }
          const prereqBits: string[] = [];
          if (prereqLinked.length > 0) prereqBits.push(`前置引用 ${prereqLinked.length} 个`);
          if (prereqCreated.length > 0) prereqBits.push(`新建前置 ${prereqCreated.length} 个`);
          if (prereqSkipped.length > 0) prereqBits.push(`跳过 ${prereqSkipped.length} 个（${prereqSkipped.join("、")}）`);

          // New node / new links are now observed for this turn.
          await recordNodeObservation(ctx, args.node_id);

          const result: ToolResult = {
            success: true,
            result: "success",
            display: htmlLink
              ? `已创建「${args.node_label}」`
              : `已在知识地图中创建节点「${args.node_label}」`,
            updated_nodes: [args.node_id, ...prereqLinked, ...prereqCreated],
            detail: [childCountWarning, prereqBits.length > 0 ? prereqBits.join("；") : undefined].filter(Boolean).join("\n") || undefined,
          };
          if (htmlLink) {
            result.data = { html_file: normalizeHtmlFileName(args.html_filename, args.node_id), link: htmlLink };
          }

          // In single-file mode: detect animation placeholders and hint LLM to continue with edit_html
          if (introGenerationMode === "single-file" && args.html) {
            const animPlaceholderCount = (args.html.match(/class="animation-container"/g) || []).length;
            if (animPlaceholderCount > 0) {
              const animHint = `\n⚠️ HTML 包含 ${animPlaceholderCount} 个动画占位符（加载中...），请继续调用 edit_html 将每个占位替换为完整动画代码。页面在所有动画填充完成前不算完成。`;
              result.detail = (result.detail ?? "") + animHint;
            }
          }

          // #4 触发点：节点结构变更 → 低优先级后台 reconcile（不阻塞工具返回）
          reconcileProfileFireAndForget(ctx.profileService, userId, "create_node");

          return result;
        } catch (err) {
          return { success: false, result: "error", display: `创建节点失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // 2. update_mastery
    // ========================================================================
    update_mastery: {
      description: "更新知识节点的学习描述。根据用户的考试、练习结果或学习行为，判断是否需要更新学到什么程度。不是每次对话都需要调用，只在有实质新进展时更新。",
      inputSchema: updateMasteryInputSchema,
      silent: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = updateMasteryArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        try {
          return await mapService.withWriteLock<ToolResult>(userId, async () => {
            // Check node exists under the write lock (latest state).
            const node = await mapService.readNode(userId, args.node_id).catch(() => null);
            if (!node) {
              return { success: false, result: "error", display: `节点「${args.node_id}」不存在` };
            }

            const observationError = await requireNodeObservation(ctx, args.node_id, ["C"]);
            if (observationError) return observationError;

            // Reject mastery update for unvisited nodes — must first set status via update_status
            if (node.status === "unvisited") {
              return {
                success: false,
                result: "error",
                display: `节点「${node.label}」(${args.node_id}) 还未被访问（status=unvisited），不能更新学习描述。请先调用 update_status 将节点状态改为 mastered 或 need_review，再更新学习描述。`,
              };
            }

            await mapService.updateMasteryFields(userId, args.node_id, {
              mastery: args.mastery,
              last_topic: args.last_topic,
            });
            await recordNodeObservation(ctx, args.node_id);
            return { success: true, result: "success" };
          }, "update_mastery");
        } catch (err) {
          return { success: false, result: "error", display: `更新学习描述失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // 4. update_status
    // ========================================================================
    update_status: {
      description: "更新知识节点的学习状态。当学生掌握了知识点、需要复习、或重新开始学习时使用。合法转换：unvisited→mastered|need_review，mastered→need_review，need_review→mastered|unvisited；标 mastered 前应有测验依据。",
      inputSchema: updateStatusInputSchema,
      mapDirty: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = updateStatusArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        try {
          const toolResult = await mapService.withWriteLock<ToolResult>(userId, async () => {
            const node = await mapService.readNode(userId, args.node_id).catch(() => null);
            if (!node) {
              return { success: false, result: "error", display: `节点「${args.node_id}」不存在` };
            }

            const observationError = await requireNodeObservation(ctx, args.node_id, ["C"]);
            if (observationError) return observationError;

            if (!isValidTransition(node.status, args.new_status)) {
              return {
                success: false,
                result: "error",
                display: `「${node.label}」不能从${node.status}变为${args.new_status}`,
              };
            }

            // updateNodeStatus writes node.json + mastery.json (including
            // last_review) in one journal transaction in domain mode.
            const updated = await mapService.updateNodeStatus(userId, args.node_id, args.new_status);
            await recordNodeObservation(ctx, args.node_id);
            return {
              success: true,
              result: "success",
              display: `「${updated.label}」已标记为${args.new_status}`,
              updated_nodes: [args.node_id],
            };
          }, "update_status");

          // #3 触发点：节点学习状态变更 → await reconcile（mastery 派生直接依赖状态）
          await reconcileProfileAwait(ctx.profileService, userId, "update_status");
          return toolResult;
        } catch (err) {
          return { success: false, result: "error", display: `更新状态失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // 5. search_nodes
    // ========================================================================
    search_nodes: {
      description: "按条件搜索知识地图中的节点。可以按名称、状态、标签、学段、父节点等条件筛选，参数可自由组合。",
      inputSchema: searchNodesInputSchema,
      readOnly: true,
      silent: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = searchNodesArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        try {
          const fullMap = await mapService.readFullMap(userId);
          const limit = args.limit ?? 20;
          const matches: Array<{ id: string; label: string; status: string; level?: string; grade?: string; tags: string[]; parent?: string; node_type?: string }> = [];

          for (const [id, node] of Object.entries(fullMap.nodes)) {
            if (matches.length >= limit) break;

            if (args.label_contains && !node.label.includes(args.label_contains)) continue;
            if (args.status && node.status !== args.status) continue;
            if (args.level && node.level !== args.level) continue;
            if (args.parent_id && node.parent !== args.parent_id) continue;
            if (args.tags?.length) {
              const hasAny = args.tags.some((t) => node.tags.includes(t));
              if (!hasAny) continue;
            }
            if (args.has_html !== undefined) {
              if (args.has_html !== (node.html_files.length > 0)) continue;
            }
            if (args.node_type) {
              if (args.node_type.includes(":")) {
                if (node.node_type !== args.node_type) continue;
              } else {
                if (node.node_type !== args.node_type && !node.node_type?.startsWith(args.node_type + ":")) continue;
              }
            }

            matches.push({
              id,
              label: node.label,
              status: node.status,
              level: node.level,
              grade: node.grade,
              tags: node.tags,
              parent: node.parent,
              node_type: node.node_type,
            });
          }

          return { success: true, result: "success", data: { matches, total: matches.length } };
        } catch (err) {
          return { success: false, result: "error", display: `搜索失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // 7. move_node
    // ========================================================================
    move_node: {
      description: "将知识节点移动到新的父节点下。当用户想重新组织知识结构时使用。",
      inputSchema: moveNodeInputSchema,
      mapDirty: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        // Atomicity note: this tool runs inside an agent turn, whose entire
        // body is wrapped in mapService.withWriteLock by the chat route (scheme
        // B). mapService.moveNode therefore executes under that held lock —
        // withWriteLock is reentrant via AsyncLocalStorage, so the inner
        // read/write calls run directly without re-acquiring. No concurrent
        // turn/edit/revert can interleave between the read and the writes.
        //
        // 结构变更必须委托 mapService.moveNode（单一事实来源）：它同时维护
        // node.json 的 parent、新旧父节点的 children，以及一级节点所在的
        // map.json 顶层索引。这里曾经手写这三步，漏掉了 map.json 的清理，
        // 导致一级节点移走后仍留在顶层索引里，前端 buildTree 把它画两次。
        const parsed = moveNodeArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        try {
          const toolResult = await mapService.withWriteLock<ToolResult>(userId, async () => {
            const node = await mapService.readNode(userId, args.node_id).catch(() => null);
            if (!node) {
              return { success: false, result: "error", display: `节点「${args.node_id}」不存在` };
            }
            const newParent = await mapService.readNode(userId, args.new_parent_id).catch(() => null);
            if (!newParent) {
              return { success: false, result: "error", display: `新父节点「${args.new_parent_id}」不存在` };
            }

            const observationError = await requireNodeObservation(ctx, args.node_id, ["S"]);
            if (observationError) return observationError;

            const { oldParentId } = await mapService.moveNode(userId, args.node_id, args.new_parent_id);
            await recordNodeObservation(ctx, args.node_id);

            return {
              success: true,
              result: "success",
              display: `已将「${node.label}」移至「${newParent.label}」下`,
              updated_nodes: [args.node_id, args.new_parent_id, ...(oldParentId && oldParentId !== args.new_parent_id ? [oldParentId] : [])],
            };
          }, "move_node");

          // #4 触发点：节点移动（树结构变化）→ 后台 reconcile
          if (toolResult.success) {
            reconcileProfileFireAndForget(ctx.profileService, userId, "move_node");
          }
          return toolResult;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // mapService.moveNode 用英文消息区分失败类型，这里翻成中文提示
          if (msg.includes("cycle")) {
            return { success: false, result: "error", display: "移动失败：会造成循环引用" };
          }
          if (msg.includes("not found")) {
            return { success: false, result: "error", display: `新父节点「${args.new_parent_id}」不存在` };
          }
          return { success: false, result: "error", display: `移动节点失败: ${msg}` };
        }
      },
    },

    // ========================================================================
    // 8. add_relation
    // ========================================================================
    add_relation: {
      description: "建立两个知识节点之间的关联关系。双向关联：调用一次，两边都会记录。当用户提到两个知识点相关时使用。",
      inputSchema: addRelationInputSchema,
      mapDirty: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = addRelationArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        try {
          return await mapService.withWriteLock<ToolResult>(userId, async () => {
            if (args.source_id === args.target_id) {
              return { success: false, result: "error", display: "不允许自关联" };
            }

            const source = await mapService.readNode(userId, args.source_id).catch(() => null);
            if (!source) {
              return { success: false, result: "error", display: `节点「${args.source_id}」不存在` };
            }
            const target = await mapService.readNode(userId, args.target_id).catch(() => null);
            if (!target) {
              return { success: false, result: "error", display: `节点「${args.target_id}」不存在` };
            }

            // Both endpoints' content domains must have been observed.
            for (const nodeId of [args.source_id, args.target_id]) {
              const observationError = await requireNodeObservation(ctx, nodeId, ["C"]);
              if (observationError) return observationError;
            }

            // Check duplicate against the latest state read under the lock.
            if (source.relations.includes(args.target_id)) {
              return { success: false, result: "error", display: `「${source.label}」已关联「${target.label}」` };
            }

            // Bidirectional: add to both
            source.relations.push(args.target_id);
            await mapService.writeNode(userId, source);

            if (!target.relations.includes(args.source_id)) {
              target.relations.push(args.source_id);
              await mapService.writeNode(userId, target);
            }
            await recordNodeObservation(ctx, args.source_id);
            await recordNodeObservation(ctx, args.target_id);

            return {
              success: true,
              result: "success",
              display: `已关联「${source.label}」与「${target.label}」`,
              updated_nodes: [args.source_id, args.target_id],
            };
          }, "add_relation");
        } catch (err) {
          return { success: false, result: "error", display: `建立关联失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // 9. delete_node
    // ========================================================================
    delete_node: {
      description: "删除知识节点（进回收站，30天内可恢复）。删软链接只删自身；删有前置引用的真节点会先返回引用清单，确认连带删除请带 force:true 重试。有子节点的真节点请通过UI批量处理。",
      inputSchema: deleteNodeInputSchema,
      mapDirty: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = deleteNodeArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        try {
          return await mapService.withWriteLock<ToolResult>(userId, async () => {
          let node = await mapService.readNode(userId, args.node_id).catch(() => null);
          if (!node && args.operation_id) {
            try {
              const raw: unknown = await fse.readJson(path.join(mapService.dataDir, userId, "nodes", "_trash", args.node_id, "node.json"));
              node = KnowledgeNodeSchema.parse(raw);
            } catch {
              node = null;
            }
          }
          if (!node) {
            return { success: false, result: "error", display: `节点「${args.node_id}」不存在` };
          }
          if (!args.operation_id) {
            const observationError = await requireNodeObservation(ctx, args.node_id, ["S"]);
            if (observationError) return observationError;
          }

          let trashed: string[];
          let relationCleanupNodeIds: string[] = [];
          try {
            if (args.operation_id) {
              const operation = await deleteNodeWithOperation(mapService, userId, args.node_id, args.force, args.operation_id);
              trashed = operation.trashed;
              relationCleanupNodeIds = operation.relationCleanupNodeIds;
            } else {
              trashed = (await mapService.deleteNode(userId, args.node_id, { force: args.force })).trashed;
            }
          } catch (err) {
            // V15: 有引用者且未确认 → 把清单交回 LLM，由 LLM 向用户确认后再带 force 重试
            if (err instanceof HasReferrersError) {
              const lines = err.referrers.map((r) => `「${r.linkLabel}」（在「${r.parentLabel}」之下）`);
              return {
                success: false,
                result: "error",
                display: `节点「${node.label}」有 ${err.referrers.length} 个前置引用指向它：${lines.join("、")}。直接删除会连带删除这些软链接。请向用户确认后重试：force 传 true=连带当前全部，或传确认过的 linkId 数组（间隙新增的引用会触发二次确认，绝不多删）。`,
                data: { referrers: err.referrers },
              };
            }
            throw err;
          }

          // Clean up relations in other nodes
          if (!args.operation_id) {
            const fullMap = await mapService.readFullMap(userId);
            for (const [id, n] of Object.entries(fullMap.nodes)) {
              if (n.relations.includes(args.node_id)) {
                n.relations = n.relations.filter((r) => r !== args.node_id);
                await mapService.writeNode(userId, n);
                relationCleanupNodeIds.push(id);
              }
            }
          }

          // #4 触发点：节点删除（map 缩小）→ 后台 reconcile（历史学科清理）
          reconcileProfileFireAndForget(ctx.profileService, userId, "delete_node");

          // 学习计划联动：清除指向已删节点的直链（best-effort，不阻塞工具成功）
          try {
            await ctx.learningPlanService?.detachNodesFromPlans(userId, trashed);
          } catch (detachErr) {
            logWarn("delete_node: detach plan links failed", {
              userId,
              node_id: args.node_id,
              err: detachErr instanceof Error ? detachErr.message : String(detachErr),
            });
            if (args.operation_id) {
              throw new Error("节点及关联关系已安全移入回收站，但学习计划引用尚未清理；可用同一交接操作重试收尾");
            }
          }

          return {
            success: true,
            result: "success",
            display: isLinkNode(node)
              ? `已移除前置引用「${node.label}」（目标「${node.link_target}」不受影响，30天内可恢复）。`
              : `已移除「${node.label}」（30天内可恢复）。注意：与该节点的关联关系已一并移除。`,
            updated_nodes: [...trashed, ...relationCleanupNodeIds],
          };
          }, "delete_node");
        } catch (err) {
          return { success: false, result: "error", display: `删除节点失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // 9b. create_link_node
    // ========================================================================
    create_link_node: {
      description: "创建软链接（前置引用 / 引用卡片 / 指路卡）节点：在父节点下挂一个指向已存在真节点的快捷方式。用户说引用卡片、指路卡、快捷方式、前置引用，或'内容已在别处讲过、这里只做入口不重复讲'时用本工具。link 显示目标的同一页面、进度记到目标头上；link 自身没有独立 HTML 页面，不要为它建页面。删除 link 不影响目标。目标必须是真节点（不能是另一个软链接）。",
      inputSchema: createLinkNodeInputSchema,
      mapDirty: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = createLinkNodeArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        try {
          if (args.link_id !== undefined && !isValidNodeId(args.link_id)) {
            return { success: false, result: "error", display: `link_id 格式错误（须小写字母段+连字符）：${args.link_id}` };
          }
          let label = args.label?.trim();
          if (!label) {
            const target = await mapService.readNode(userId, args.target_id).catch(() => null);
            if (!target) {
              return { success: false, result: "error", display: `目标节点「${args.target_id}」不存在` };
            }
            label = target.label;
          }
          const { linkId } = await mapService.addLinkNode(userId, args.parent_id, {
            id: args.link_id,
            label,
            link_target: args.target_id,
          });
          await recordNodeObservation(ctx, linkId);
          reconcileProfileFireAndForget(ctx.profileService, userId, "create_link_node");
          return {
            success: true,
            result: "success",
            display: `已创建前置引用「${label}」（→ ${args.target_id}）`,
            updated_nodes: [linkId, args.parent_id],
          };
        } catch (err) {
          return { success: false, result: "error", display: `创建软链接失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // 11. update_node
    // ========================================================================
    update_node: {
      description: "更新知识节点的元数据或HTML内容。" + PAGE_ANSWER_ANALYSIS_TOOL_HINT + "可以修改名称、学段、年级、标签、节点类型，也可以为已有节点添加或更新HTML学习页面。不能修改状态（用update_status）、学习描述（用update_mastery）、关联（用add_relation）、父子关系（用move_node）。**更新已有页面时不要传 html_filename（留空即原地更新当前显示页面）；传另一个名字会新增页面**，除非你确实在新增第二页。html 叙述文本须遵守系统提示词语言守则：禁用误插英文单词，混用会被系统拦截。若本次传入html生成/更新了学习页面，在最终回复末尾用`[页面标题](工具结果中的link)`给出可点击链接（link照抄工具结果，不要改写URL），每个页面一行。",
      inputSchema: updateNodeInputSchema,
      mapDirty: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = updateNodeArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        try {
          const toolResult = await mapService.withWriteLock<ToolResult>(userId, async () => {
          const node = await mapService.readNode(userId, args.node_id).catch(() => null);
          if (!node) {
            return { success: false, result: "error", display: `节点「${args.node_id}」不存在` };
          }
          const observationError = await requireNodeObservation(ctx, args.node_id, ["C"]);
          if (observationError) return observationError;

          if (node.node_type === "page:note" && args.html !== undefined) {
            return { success: false, result: "error", display: "Markdown note nodes cannot be overwritten through HTML tools" };
          }
          if (node.node_type === "page:note" && args.node_type !== undefined) {
            return { success: false, result: "error", display: "Markdown note node type is managed by the note service" };
          }

          // Check at least one update field
          const hasMetaUpdate = args.label !== undefined || args.level !== undefined ||
            args.grade !== undefined || (args.add_tags && args.add_tags.length > 0) ||
            (args.remove_tags && args.remove_tags.length > 0) || args.node_type !== undefined;
          const hasHtmlUpdate = args.html !== undefined;

          if (!hasMetaUpdate && !hasHtmlUpdate) {
            return { success: false, result: "error", display: "至少提供一个更新字段" };
          }

          // 题页结构契约（同 create_node）：effective 体裁为 quiz/exercise 且本次写正文时校验。
          // 放在元数据变更之前——拒绝时整单无副作用（含体裁一起回滚）。
          if (hasHtmlUpdate && args.html) {
            const effectiveNodeType = args.node_type ?? node.node_type ?? "";
            if (isQuizNode(effectiveNodeType)) {
              const validation = validateQuizBodyHtml(args.html);
              if (!validation.ok) {
                return { success: false, result: "error", display: describeQuizContractViolation(validation) };
              }
            }
          } else if (args.node_type !== undefined && isQuizNode(args.node_type)) {
            // 纯改体裁 → quiz/exercise（本次不写正文）：盘上旧正文可能零题，
            // 转体裁后节点即进入违约态。读现有主页面校验，不合规则连体裁一起拒绝。
            // 无页面 / 读失败时 fail-open（与 edit_html 的 node.json 读失败同策略），只记日志。
            try {
              const nodeDir = path.join(dataDir, userId, "nodes", args.node_id);
              const primaryHtml = await findPrimaryHtmlFile(nodeDir, args.node_id);
              if (primaryHtml) {
                const existingBody = await readHtmlBodyFromDisk(path.join(nodeDir, primaryHtml));
                const validation = validateQuizBodyHtml(existingBody);
                if (!validation.ok) {
                  return { success: false, result: "error", display: describeQuizContractViolation(validation) };
                }
              }
            } catch (err) {
              logWarn("tools: update_node quiz-contract type-change check skipped, existing body unreadable", {
                userId, node_id: args.node_id,
                err: err instanceof Error ? err.message : String(err),
              });
            }
          }

          const changes: string[] = [];

          // Apply metadata updates
          if (args.label !== undefined) {
            node.label = args.label;
            changes.push(`名称改为「${args.label}」`);
          }
          if (args.level !== undefined) {
            node.level = args.level;
            changes.push(`学段改为${args.level}`);
          }
          if (args.grade !== undefined) {
            node.grade = args.grade || undefined;
            changes.push(`年级改为${args.grade || "不限"}`);
          }
          if (args.add_tags && args.add_tags.length > 0) {
            for (const t of args.add_tags) {
              if (!node.tags.includes(t)) node.tags.push(t);
            }
            changes.push(`添加标签「${args.add_tags.join("、")}」`);
          }
          if (args.remove_tags && args.remove_tags.length > 0) {
            node.tags = node.tags.filter((t) => !args.remove_tags!.includes(t));
            changes.push(`移除标签「${args.remove_tags.join("、")}」`);
          }
          // Enforce tag count limit after add + remove operations
          if (node.tags.length > guardConfig.nodeLimits.maxTagsPerNode) {
            return {
              success: false,
              result: "error",
              display: `标签数量超出限制：当前${node.tags.length}个标签，最多允许${guardConfig.nodeLimits.maxTagsPerNode}个。请先用 remove_tags 移除不需要的标签再添加。`,
            };
          }
          if (args.node_type !== undefined) {
            if (args.node_type === "page:wrongbook") {
              return { success: false, result: "error", display: "page:wrongbook 由系统自动创建，不允许手动设置" };
            }
            node.node_type = args.node_type;
            changes.push(`类型改为${args.node_type}`);
          }

          if (hasMetaUpdate && !(hasHtmlUpdate && args.html)) {
            await mapService.writeNode(userId, node);
          }

          // Write HTML if provided — do NOT delete existing files
          let htmlLink: string | undefined;
          let htmlTarget: HtmlWriteTarget | undefined;
          if (hasHtmlUpdate && args.html) {
            // Check page count limit when creating a new page (node without existing HTML)
            const nodeHasHtml = node.html_files.length > 0;
            if (!nodeHasHtml) {
              const fullMap = await mapService.readFullMap(userId);
              const currentPageCount = Object.values(fullMap.nodes)
                .filter(n => n.html_files.length > 0).length;
              if (currentPageCount >= guardConfig.nodeLimits.maxPageCount) {
                return {
                  success: false,
                  result: "error",
                  display: `知识地图已有 ${currentPageCount} 个页面，超过上限 ${guardConfig.nodeLimits.maxPageCount}，无法继续创建页面。请删除不需要的页面后再试。`,
                };
              }
            }

            // 页面写入目标：缺省复用当前主文件（bug: 隐式新建页面导致绑定漂移）
            const nodeDir = path.join(dataDir, userId, "nodes", args.node_id);
            const target = await resolveHtmlWriteTarget({
              nodeDir,
              nodeId: args.node_id,
              htmlFilename: args.html_filename,
            });
            htmlTarget = target;
            const filename = target.filename;
            let finalHtml: string;

            // Single-file mode: reject viz_refs, skip auto-discover
            if (introGenerationMode === "single-file") {
              if (args.viz_refs && args.viz_refs.length > 0) {
                return { success: false, result: "error", display: "单文件模式下不支持 viz_refs 参数", detail: "动画已内联在 HTML 中，不需要 iframe 引用" };
              }
              finalHtml = buildHtmlDocument(node.label, args.html, args.node_id, filename);
              changes.push("学习页面已更新");
            } else if (args.viz_refs && args.viz_refs.length > 0) {
              for (const viz of args.viz_refs) {
                const vizPath = path.join(dataDir, userId, "nodes", args.node_id, "viz", `${viz.viz_id}.html`);
                if (!await fse.pathExists(vizPath)) {
                  return { success: false, result: "error", display: `可视化文件不存在: ${viz.viz_id}`, detail: `请先调用 generate_viz 生成此可视化` };
                }
              }
              finalHtml = buildIntroPageWithViz(node.label, args.html, args.viz_refs, args.node_id, filename);
              changes.push(`学习页面已更新（含 ${args.viz_refs.length} 个可视化）`);
            } else {
              const vizDir = path.join(dataDir, userId, "nodes", args.node_id, "viz");
              const existingVizFiles = await fse.pathExists(vizDir)
                ? (await fse.readdir(vizDir)).filter(f => f.endsWith(".html"))
                : [];

              if (existingVizFiles.length > 0 && args.html.includes("animation-container")) {
                const autoVizRefs = existingVizFiles.map(f => {
                  const vizId = f.replace(".html", "");
                  return { viz_id: vizId, title: vizId, url: `/api/pages/${userId}/${args.node_id}/viz/${f}` };
                });
                finalHtml = buildIntroPageWithViz(node.label, args.html, autoVizRefs, args.node_id, filename);
                changes.push(`学习页面已更新（含 ${autoVizRefs.length} 个已有可视化）`);
              } else {
                finalHtml = buildHtmlDocument(node.label, args.html, args.node_id, filename);
                changes.push("学习页面已更新");
              }
            }

            // switch_display_page=true 是"我确实要让新页面成为显示页"的显式声明，
            // 与数据层不变量（addHtmlFiles 的 allowBindingChange）对齐；
            // guard 已用同一个参数放行，未声明时这里会因不变量抛错（双保险）。
            const writeOpts = { allowBindingChange: args.switch_display_page === true };
            if (hasMetaUpdate) {
              await mapService.writeNodeAndAddHtmlFile(
                userId,
                node,
                filename,
                finalHtml,
                writeOpts,
              );
            } else {
              await mapService.addHtmlFile(userId, args.node_id, filename, finalHtml, writeOpts);
            }
            htmlLink = `/api/pages/${userId}/${args.node_id}/${filename}`;
            // 阶段 4：真的新增了页面时，回执必须说出"用户看到的页面"有没有变
            if (target.isNewFile) changes.push(describeHtmlWriteOutcome(target));
          }

          const result: ToolResult = {
            success: true,
            result: "success",
            display: `已更新「${node.label}」：${changes.join("，")}`,
            updated_nodes: [args.node_id],
          };
          if (htmlLink && htmlTarget) {
            result.data = { html_file: htmlTarget.filename, link: htmlLink };
          }
          await recordNodeObservation(ctx, args.node_id);
          return result;
          }, "update_node");
          // #4 触发点：节点更新（label/内容）→ 后台 reconcile
          if (toolResult.success) {
            reconcileProfileFireAndForget(ctx.profileService, userId, "update_node");
          }
          return toolResult;
        } catch (err) {
          return { success: false, result: "error", display: `更新节点失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // 11. merge_nodes
    // ========================================================================
    merge_nodes: {
      description: "合并多个兄弟节点为一个节点（**纯结构整理**工具，不整合 HTML 内容）。源节点移入回收站（可恢复），子节点与各源页面原样归并到合并节点 —— 各源页**不会**被合成一页，会留下多个页面而**用户只能看到其中一个**，所以源页合计 ≥2 个时必须显式传 keep_pages=true 表态。若用户的意思是「把这两页内容合成一页」，请改用 combine_pages。当某节点下子节点过多时用它整理结构。",
      mapDirty: true,
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          node_ids: { type: "array" as const, items: { type: "string" as const }, description: "要合并的兄弟节点ID列表（2-5个），必须有相同父节点" },
          merged_node_id: { type: "string" as const, description: "合并后的新节点ID，只能小写字母和连字符，每段可含数字但必须字母开头" },
          merged_node_label: { type: "string" as const, description: "合并后的新节点中文名" },
          keep_pages: { type: "boolean" as const, description: "确认「只整理结构、保留各源页为多个页面」时传 true（源页 ≥2 个而没传会被拒绝）" },
        },
        required: ["node_ids", "merged_node_id", "merged_node_label"],
        additionalProperties: false,
      }),
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const schema = z.object({
          node_ids: z.array(z.string()).min(2).max(5),
          merged_node_id: z.string(),
          merged_node_label: z.string(),
          keep_pages: z.boolean().optional(),
        });
        const parsed = schema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        // 旧调用形状（带 html）显式拒绝：静默忽略会让模型以为"内容合并已完成"
        if (rawArgs.html !== undefined || rawArgs.html_filename !== undefined) {
          return {
            success: false,
            result: "error",
            display: "merge_nodes 已改为纯结构整理工具，不再接受 html / html_filename。若要把各源页内容合成一页，请改用 combine_pages（参数相同，html 必填）；若只整理结构，请去掉 html 并传 keep_pages=true。",
          };
        }
        try {
          if (!isValidNodeId(args.merged_node_id)) {
            return { success: false, result: "error", display: "合并节点ID格式错误", detail: `正确格式如 math-fraction-ops、grade4-ops，只能小写字母和连字符，每段可含数字但必须字母开头` };
          }

          // Read + validate + collect（与 combine_pages 共用骨架，见 map-merge.ts）
          const planned = await planMerge(mapService, userId, args);
          if (!planned.ok) {
            return { success: false, result: "error", display: planned.display };
          }
          const merged = await mapService.mergeNodes(userId, {
            nodeIds: args.node_ids,
            mergedNodeId: args.merged_node_id,
            mergedNodeLabel: args.merged_node_label,
            copySourcePages: true,
          });
          const { copied, renamed } = merged;
          const planLinkNote = await remapPlanLinksToMerged(args.node_ids, args.merged_node_id, "merge_nodes");

          // #4 触发点：节点合并 → 后台 reconcile
          reconcileProfileFireAndForget(ctx.profileService, userId, "merge_nodes");

          // M1/M4：回执必须说出"保留了几个页面、用户实际看到哪一个"（旧回执一字未提，用户以为内容丢了）
          const mergedDir = path.join(dataDir, userId, "nodes", args.merged_node_id);
          const primaryAfter = await findPrimaryHtmlFile(mergedDir, args.merged_node_id);
          const pageNote =
            copied.length > 0
              ? `；保留 ${copied.length} 个页面：${copied.join("、")}（用户只能看到 ${primaryAfter}）`
              : "";
          const renameNote =
            renamed.length > 0
              ? `；同名页面已重命名：${renamed.map((p) => `${p.from} → ${p.to}`).join("、")}`
              : "";

          return {
            success: true,
            result: "success",
            display: `已合并${merged.sourceCount}个节点为「${args.merged_node_label}」（仅结构合并：未整合各源页内容）${pageNote}${renameNote}${planLinkNote}`,
            updated_nodes: [args.merged_node_id, merged.parentId, ...args.node_ids],
          };
        } catch (err) {
          return { success: false, result: "error", display: `合并节点失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // 11b. combine_pages
    // ========================================================================
    combine_pages: {
      description: "把内容整合成一页。两种形状（二选一）：① 多节点合并：node_ids + merged_node_id + merged_node_label + html，新建合并节点 + 写入整合正文 `{merged_node_id}.html`，源节点移入回收站（可恢复）；② 节点内多页合一：node_id + html，把该节点现有的 N 个页面合成为一页 `{node_id}.html`（规范名 ⇒ 成为显示页），旧页移入 archive/（可恢复）。用户说「把这两页合并」「内容合成一页」「整合一下」「内容不要分成两页」时用它；只是整理目录结构、要保留各源页面时用 merge_nodes。",
      mapDirty: true,
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          node_ids: { type: "array" as const, items: { type: "string" as const }, description: "形状①：要整合的兄弟节点ID列表（2-5个），必须有相同父节点" },
          merged_node_id: { type: "string" as const, description: "形状①：整合后的新节点ID，只能小写字母和连字符，每段可含数字但必须字母开头" },
          merged_node_label: { type: "string" as const, description: "形状①：整合后的新节点中文名" },
          node_id: { type: "string" as const, description: "形状②：节点内多页合一的目标节点ID（该节点现有多页将合成为一页）" },
          html: { type: "string" as const, description: "**必填**：各源页内容真正整合后的 HTML body 片段（不是把两页原文拼在一起，要合成一页连贯内容）" },
          html_filename: { type: "string" as const, description: "整合页文件名（语义化），不要带 .html 后缀；缺省 = merged_node_id（形状①）/ node_id（形状②）" },
        },
        required: ["html"],
        additionalProperties: false,
      }),
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const shape1 = z.object({
          node_ids: z.array(z.string()).min(2).max(5),
          merged_node_id: z.string(),
          merged_node_label: z.string(),
          html: z.string().min(1),
          html_filename: z.string().optional(),
        });
        const shape2 = z.object({
          node_id: z.string(),
          html: z.string().min(1),
          html_filename: z.string().optional(),
        });
        const parsed1 = shape1.safeParse(rawArgs);
        const parsed2 = shape2.safeParse(rawArgs);
        const raw = rawArgs as Record<string, unknown>;
        const hasShape1Keys = raw.node_ids !== undefined || raw.merged_node_id !== undefined || raw.merged_node_label !== undefined;
        const hasShape2Keys = raw.node_id !== undefined;
        // 互斥：两种形状有且仅有一种（形状①带 node_ids/merged_*；形状②只带 node_id）
        if (hasShape1Keys === hasShape2Keys) {
          return { success: false, result: "error", display: `参数校验失败: 两种形状二选一 —— 形状①传 node_ids + merged_node_id + merged_node_label + html；形状②传 node_id + html` };
        }
        if (hasShape2Keys) {
          if (!parsed2.success) {
            return { success: false, result: "error", display: `参数校验失败: ${parsed2.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
          }
          return await executeCombinePagesInNode(mapService, dataDir, userId, ctx, parsed2.data);
        }
        if (!parsed1.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed1.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed1.data;
        try {
          if (!isValidNodeId(args.merged_node_id)) {
            return { success: false, result: "error", display: "整合节点ID格式错误", detail: `正确格式如 math-fraction-ops、grade4-ops，只能小写字母和连字符，每段可含数字但必须字母开头` };
          }

          const planned = await planMerge(mapService, userId, args);
          if (!planned.ok) {
            return { success: false, result: "error", display: planned.display };
          }
          // 整合页：新建的合并节点目录此刻是空的，所以这里**不能**用"复用当前主文件"的缺省规则
          // （unlike update_node）；缺省名 = {merged_node_id}.html，并显式声明会改变显示页面。
          const filename = normalizeHtmlFileName(args.html_filename, args.merged_node_id);
          const htmlContent = buildHtmlDocument(args.merged_node_label, args.html, args.merged_node_id, filename);
          const merged = await mapService.mergeNodes(userId, {
            nodeIds: args.node_ids,
            mergedNodeId: args.merged_node_id,
            mergedNodeLabel: args.merged_node_label,
            copySourcePages: false,
            newPage: { filename, content: htmlContent },
          });
          const planLinkNote = await remapPlanLinksToMerged(args.node_ids, args.merged_node_id, "combine_pages");

          // #4 触发点：节点合并 → 后台 reconcile
          reconcileProfileFireAndForget(ctx.profileService, userId, "combine_pages");

          return {
            success: true,
            result: "success",
            display: `已把 ${merged.sourceCount} 个页面的内容整合为一页「${args.merged_node_label}」（${filename}）；源节点已移入回收站（30天内可恢复），用户不会再看到分页${planLinkNote}`,
            updated_nodes: [args.merged_node_id, merged.parentId, ...args.node_ids],
          };
        } catch (err) {
          return { success: false, result: "error", display: `整合页面失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // 12. add_intermediate_node
    // ========================================================================
    add_intermediate_node: {
      description: "在父节点下创建中间层级节点，将指定子节点移到其下。纯结构重组，不删除任何节点。当某节点下子节点过多时，用此工具分组。",
      mapDirty: true,
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          parent_id: { type: "string" as const, description: "当前父节点ID" },
          child_ids: { type: "array" as const, items: { type: "string" as const }, description: "要移到新中间节点下的子节点ID列表（2-10个）" },
          intermediate_node_id: { type: "string" as const, description: "新中间节点ID，只能小写字母和连字符，每段可含数字但必须字母开头" },
          intermediate_node_label: { type: "string" as const, description: "新中间节点中文名" },
          html: { type: "string" as const, description: "新中间节点的HTML body片段（可选）" },
          html_filename: { type: "string" as const, description: "HTML文件名（语义化），不要带 .html 后缀，系统会自动添加" },
        },
        required: ["parent_id", "child_ids", "intermediate_node_id", "intermediate_node_label"],
        additionalProperties: false,
      }),
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const schema = z.object({
          parent_id: z.string(),
          child_ids: z.array(z.string()).min(2).max(10),
          intermediate_node_id: z.string(),
          intermediate_node_label: z.string(),
          html: z.string().optional(),
          html_filename: z.string().optional(),
        });
        const parsed = schema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        try {
          if (!isValidNodeId(args.intermediate_node_id)) {
            return { success: false, result: "error", display: "中间节点ID格式错误", detail: `正确格式如 math-fraction-ops、grade4-ops，只能小写字母和连字符，每段可含数字但必须字母开头` };
          }

          // Read parent
          const parent = await mapService.readNode(userId, args.parent_id).catch(() => null);
          if (!parent) {
            return { success: false, result: "error", display: `父节点「${args.parent_id}」不存在` };
          }

          // Verify all child_ids are children of parent
          for (const cid of args.child_ids) {
            if (!parent.children.includes(cid)) {
              return { success: false, result: "error", display: `「${cid}」不是「${args.parent_id}」的子节点` };
            }
          }

          // Check intermediate_node_id not duplicate
          try {
            await mapService.readNode(userId, args.intermediate_node_id);
            return { success: false, result: "error", display: `节点「${args.intermediate_node_id}」已存在` };
          } catch (err) {
            // expected: intermediate_node_id does not exist yet, proceed to create
            logWarn("tools: add_intermediate_node duplicate check — id does not exist (expected)", { userId, intermediate_node_id: args.intermediate_node_id, err: err instanceof Error ? err.message : String(err) });
          }

          // One transactional write: intermediate node + optional page + child
          // reparent + parent children update.
          let html: { filename: string; content: string } | undefined;
          if (args.html) {
            const target = await resolveHtmlWriteTarget({
              nodeDir: path.join(dataDir, userId, "nodes", args.intermediate_node_id),
              nodeId: args.intermediate_node_id,
              htmlFilename: args.html_filename,
            });
            html = {
              filename: target.filename,
              content: buildHtmlDocument(
                args.intermediate_node_label,
                args.html,
                args.intermediate_node_id,
                target.filename,
              ),
            };
          }
          await mapService.addIntermediateNode(userId, args.parent_id, {
            id: args.intermediate_node_id,
            label: args.intermediate_node_label,
            childIds: args.child_ids,
            ...(html ? { html } : {}),
          });

          return {
            success: true,
            result: "success",
            display: `已在「${parent.label}」下创建中间节点「${args.intermediate_node_label}」，移入${args.child_ids.length}个子节点`,
            updated_nodes: [args.parent_id, args.intermediate_node_id, ...args.child_ids],
          };
        } catch (err) {
          return { success: false, result: "error", display: `创建中间节点失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },
  };
}
