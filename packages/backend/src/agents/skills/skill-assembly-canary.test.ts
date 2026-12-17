/**
 * skill-assembly-canary.test.ts — M9 金丝雀（T2）：三条硬编码 mock 输入的全 turn 装配金标。
 *
 * 输入原文与剧本从 m6-infra-harness.test.ts:72-112 逐字复制（故意不 import：
 * 金丝雀若与被测夹具共享定义，夹具被改时锁一起漂移；注释即理由）。
 * GOLDEN 由改动前实跑 + 人工核对（首步 22/22/22，run2 25/33/21，assistant 各 2）后 bake；
 * （M9 当时为首步 26/26/26、run2 29/37/25；M13 后 BASE 25→20，M3 后 20→21。2026-09-20 S17 更正，assistant 各 2 经 GOLDEN 核对不变）；
 * M9 期间任何一项不等即回滚当步。
 * M8 隔离：skillBatch overrides 带 skipTerminalFollowup/skipMilestones——金丝雀只锁
 * 装配字节，后台通知通道由 M8 用例覆盖；否则通知消息会污染 assistantCount。
 * （2026-09-21 S28 核对：逐项 deepEqual 已等价于整体 deepStrictEqual，不另包一层）
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { executeAgentFlow, type AgentFlowInput } from "../agent-flow.js";
import { createMockModel, type MockLLMResponse } from "../mock-llm.js";
import { ChatService } from "../../services/chat-service.js";
import { MapService } from "../../services/map-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { TestContext } from "../test-context.js";
import { readTraceLog } from "../trace.js";
import { queryBatchJob } from "../orchestrator/background-batch.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const USER = "u1";
const TEST_DIR = path.join(process.cwd(), `data-test-m9-canary-${process.pid}-${Date.now()}`);

interface Trigger {
  readonly id: "batch" | "learning" | "recap";
  readonly message: string;
  readonly skill: string;
}

const TRIGGERS: readonly Trigger[] = [
  {
    id: "batch",
    message:
      "用批量任务为勾股定理、直角三角形、平方根三个主题各生成一个介绍页（只要介绍页，不要练习题），由后台批量任务统一执行。",
    skill: "batch",
  },
  {
    id: "learning",
    message: "系统学习勾股定理，为它建一个学习计划。",
    skill: "learning",
  },
  {
    id: "recap",
    message: "总结一下数学学了什么。",
    skill: "recap",
  },
];

/** canned 剧本（与 m6 逐字相同；cacheReadTokens 给 report 真值）。 */
function scriptFor(trigger: Trigger): MockLLMResponse {
  const rounds: MockLLMResponse[] = [
    { toolCalls: [{ toolName: "activate_skill", args: { skill: trigger.skill, reason: `${trigger.id} 触发` } }] },
    { text: "已接单，转交执行轮。" },
  ];
  if (trigger.id === "batch") {
    rounds.push({ toolCalls: [{ toolName: "start_batch", args: { user_request: trigger.message } }] });
    rounds.push({ text: "已在后台生成。" });
  } else if (trigger.id === "learning") {
    rounds.push({ toolCalls: [{ toolName: "create_learning_plan", args: { goal: "学习勾股定理" } }] });
    rounds.push({ text: "学习计划已建好。" });
  } else {
    rounds.push({ toolCalls: [{ toolName: "search_nodes", args: { label_contains: "数学" } }] });
    rounds.push({ toolCalls: [{ toolName: "create_node", args: { node_id: "recap-blocked", node_label: "不该建", parent_id: "math" } }] });
    rounds.push({ text: "总结完成。" });
  }
  return { multiRound: rounds.map((r) => ({ usage: { cacheReadTokens: 4 }, ...r })) };
}

function llmConfig() {
  return {
    protocol: "openai",
    provider: "mock",
    model: "mock-model",
    api_key: "test-key",
    base_url: "http://localhost",
  };
}

async function seed(dir: string): Promise<void> {
  const ctx = new TestContext(dir);
  await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
  const index = await ctx.chatService.readIndex(USER);
  if (!index.active_session_id) await ctx.chatService.createSession(USER);
  const mapService = new MapService(dir);
  for (const nodeId of ["node-a", "node-b", "node-c"]) {
    await mapService.addNode(USER, "math", { id: nodeId, label: nodeId });
    await mapService.addHtmlFile(
      USER,
      nodeId,
      `${nodeId}.html`,
      `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"></div></body></html>`,
    );
  }
}

interface Evidence {
  readonly perStepSystemHashes: readonly string[];
  readonly perStepToolsHashes: readonly string[];
  readonly firstStepTriple: readonly string[];
  readonly toolKeysByStep: readonly (readonly string[])[];
  readonly activations: readonly string[];
  readonly assistantCount: number;
  readonly toolStarts: readonly string[];
  readonly doneCount: number;
}

async function collectSSEEvents(generator: AsyncGenerator<SSEEvent>): Promise<SSEEvent[]> {
  const events: SSEEvent[] = [];
  for await (const e of generator) events.push(e);
  return events;
}

async function runTurn(dir: string, trigger: Trigger): Promise<Evidence> {
  const keySteps: string[][] = [];
  const model = createMockModel({
    ...scriptFor(trigger),
    onCallOptions: (options: Record<string, unknown>) => {
      // AI SDK 以数组传 tools（{type:"function", name, ...}），数组序 = 装配序。
      const tools = (options as { tools?: ReadonlyArray<{ name?: unknown }> }).tools;
      keySteps.push(tools ? tools.map((t) => String(t.name)) : []);
    },
  });
  const input = {
    userId: USER,
    userMessage: trigger.message,
    dataDir: dir,
    llmConfig: llmConfig(),
    modelOverride: model as never,
    skillBatch: {
      plannerModelOverride: createMockModel({
        multiRound: [
          { toolCalls: [{ toolName: "write_subtask_spec", args: {
            taskId: "task-1", type: "explore", description: "探索",
            acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
          } }] },
          { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
          { text: "done" },
        ],
        subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "ok" } }] },
      }),
      subAgentModelOverride: createMockModel({ text: "report" }),
      skipTerminalFollowup: true,
      skipMilestones: true,
    },
  } satisfies AgentFlowInput;
  const events = await collectSSEEvents(executeAgentFlow(input));
  const doneEvents = events.filter((e) => e.type === "done");
  const traceId = (doneEvents[0] as { trace_id?: string } | undefined)?.trace_id;
  if (trigger.id === "batch") {
    const batches = await new TaskBatchService(dir).listBatches(USER);
    for (const batchId of batches) {
      let summary = await queryBatchJob(USER, dir, batchId);
      for (let i = 0; i < 200 && summary.status !== "completed" && summary.status !== "failed"; i++) {
        await new Promise((r) => setTimeout(r, 50));
        summary = await queryBatchJob(USER, dir, batchId);
      }
    }
  }
  // 只取主 turn 自己的 step 行：后台 batch 与主 turn 共用 traceId（V1/O5 串联），
  // planner 行带 phase、子 agent 行带 task_id，主 turn 行两者皆无。后台行数随终态
  // 时序不定（review 轮次），混入会导致金标抖动——金丝雀只锁主 turn 装配。
  const isMainStep = (r: unknown): boolean => {
    const row = r as { event?: string; phase?: unknown; task_id?: unknown };
    return row.event === "step_finish" && row.phase === undefined && row.task_id === undefined;
  };
  const mainRows = traceId
    ? ((await readTraceLog(dir, USER, traceId)).filter(isMainStep) as unknown as Array<Record<string, unknown>>)
    : [];
  const history = await new ChatService(dir).readHistory(USER);
  return {
    perStepSystemHashes: mainRows.map((r) => String(r.assembly_system_hash)),
    perStepToolsHashes: mainRows.map((r) => String(r.assembly_tools_hash)),
    firstStepTriple: mainRows.length > 0
      ? [String(mainRows[0].assembly_system_hash), String(mainRows[0].assembly_tools_hash), String(mainRows[0].assembly_prefix_hash)]
      : [],
    toolKeysByStep: keySteps,
    activations: events
      .filter((e) => e.type === "tool_call_start" && (e as { tool_name?: string }).tool_name === "activate_skill")
      .map((e) => String(((e as { args?: { skill?: unknown } }).args ?? {}).skill)),
    assistantCount: history.filter((m) => m.role === "assistant").length,
    toolStarts: events
      .filter((e) => e.type === "tool_call_start")
      .map((e) => String((e as { tool_name?: string }).tool_name)),
    doneCount: doneEvents.length,
  };
}

// ---------------------------------------------------------------------------
// GOLDEN（M13 实跑 dump 后 bake；run1 key 数 26→21、runN batch 29→24 / learning 37→32 / recap 25→20）
//
// 交叉自洽（M13 验证）：本文件的 runN toolsHash 与 `tools/skill-assembly-order.test.ts` 的
// 同形状 toolsHash 逐字相同 —— batch==S5、learning==S3、recap==S0/S7。两条独立锁互相印证。
//
// 2026-09-19 重新 bake（绑定漂移修复 §12.6 阶段 5，工具 description + html_filename 描述变更）：
//   · 只有 **toolsHash 变**；`perStepSystemHashes` 逐项与旧金标相同（未动 BASE / 非 html-authoring 的 instructions）。
//   · 录制语义已与旧录制不一致 ⇒ 见 `plan/tmp/todo/2026-09-19-binding-drift-leftovers.md` §1。
// 2026-09-19 S1（T13）重新 bake：`assembly-hash.ts` tools 投影改读 `inputSchema` ⇒
// `perStepToolsHashes` 与 `firstStepTriple[1..2]` 全变；`perStepSystemHashes` 不变。
// 交叉自洽（已验证）：首步 toolsHash `c9abb2b1…` == order 锁 S1/S4；batch run2 `0b8a2166…`==S5、
// learning run2 `6af64236…`==S3、recap run2 `957c326e…`==S0/S7。两条独立锁互相印证。
// 2026-09-20 重 bake（仅 perStepSystemHashes + 首步 triple[0]/[2]）：29d19e6 的 systemHash 金标
// 与所提交代码不一致（同代码跨进程稳定复现 run1 `38eddfd9…`；行为证据 tools/keys/activations/counts
// 全同；run1 文本已读检：5-Skill manifest＋M13 BASE＋seed 上下文，符合摘门意图）。
// run2 回到 9d46a54 值（batch `426edb23…`），29d19e6 的 run2 值系脏工作树产物。toolsHash 逐项未动。
// 2026-09-21 Phase3 重锚（D-M13-9a + T11 + S2 + B-2）：BASE 字节变 + combine_pages 工具字节变 ⇒
// system/tools 双变。交叉自洽已验：首步 toolsHash == order S1/S4；batch run2 ==S5、learning run2 ==S3、
// recap run2 ==S0/S7；assistant 各 2、done 各 1。
// 2026-09-21 HTML 链接报告（A：create_node/update_node/edit_html description 各加一句终态贴链接
// 指引）⇒ 仅 perStepToolsHashes + 首步 triple[1..2] 变；system/keys/activations/counts 全同。
// 交叉自洽已验（与 order 新金标）：首步 == S1/S4；batch run2 ==S5、learning run2 ==S3、recap run2 ==S0/S7。
// B3（quiz 整组搬进 Skill）：BASE 文字 −考试规范段 + BASE 工具 −2 件 + run1 manifest +1 行（quiz）
// ⇒ system/tools 双变，全量重 bake。交叉自洽已验：首步 == order S1/S4；batch run2 ==S5、
// learning run2 ==S3、recap run2 ==S0/S7；assistant 各 2、done 各 1。
// B6 修A：learning instructions +2 句（续学回落）⇒ learning run2 systemHash 变（余同），已重 bake。
// 2026-09-23 search_content：recap toolGroups ["content-search"] + instructions 追加链路
// ⇒ 仅 recap run2 变（toolsHash + toolKeys 末尾 +search_content + run2 systemHash；run1/行为计数逐项未动，
// 已用脚本核对后 bake）；batch/learning 金标逐字未动。
// 2026-09-24 create_learning_plan description 补 tasks 形状文档（线上降级骨架无 tasks，
// LLM 连猜两次才中）⇒ 仅 learning run2 toolsHash 变（48fc87→0f3673）；system/keys/activations/counts
// 全同（已用脚本核对）；交叉自洽：learning run2 == order S3 新金标。
// 2026-09-29 L3 自检工具下放（只在主聊天轮 isRun1 接）：run1 装配 +4 件
// （selfcheck_run / archive_page / adopt_page / backfill_binding，挂在 activate_skill **之前**
// ⇒ activate_skill 仍居末位）⇒ 三条 canary 的 run1 toolsHash 全变（8f92d59b→3b58de89）、
// 首步 triple[1..2] 变；**run2 与 system 逐项未动**（run2 本 turn 有 activeSkill ⇒ 不接自检工具，
// 这正是本次改动的预期边界）。行为计数（activations / assistant 各 2 / done 各 1）逐项未动。
// 交叉自洽的边界：run1 toolsHash 不再等于 order 锁 S1/S4（order 锁不接自检）⇒ run1 只由本文件锁；
// run2 的交叉自洽（batch==S5、learning==S3、recap==S0/S7）仍然成立。
// D1 出题难度阶梯：batch instructions 加「批量出题先问难度（start_batch 前）」段（+ 四页分册拆解约定）
//   ⇒ **仅 batch run2 systemHash 变**（af3af3cf→1b57c38f）；run1 systemHash（manifest 未动）、
//   perStepToolsHashes / firstStepTriple / toolKeysByStep / activations / 行为计数逐项 UNCHANGED
//   （已用 M9_DUMP_GOLDEN=1 dump 后逐键 diff 核对）。learning/recap 金标逐字未动。
//   quiz Skill 的难度阶梯不走本 canary（quiz 非 TRIGGERS 成员），由 `quiz/definition.test.ts` 的
//   instructions 字符锁 + 四档断言覆盖。
// 2026-10-10 说明书 2.0：lookup_manual description 增补 5 个新域触发场景
//   ⇒ 仅 perStepToolsHashes + firstStepTriple[1..2] 变；system/keys/activations/counts 全同
//   （M9_DUMP_GOLDEN=1 dump 后逐键 diff 核对）；交叉：batch/learning run2 == order S5/S3。
// 2026-10-10 Skill 重构 S10：SKILL_ACTIVATE_PROTOCOL 末尾加前移句（batch/learning 前移激活下游约定）
//   ⇒ 仅 run1 步 systemHash 变（782d8ffd→bbea0b88）+ 首步 triple[0]/[2] 变；runN 步 systemHash、
//   perStepToolsHashes、toolKeys、activations、行为计数逐项 UNCHANGED（协议是 run1 专属，
//   runN base 本来就不含协议——这正是本次改动的预期边界，已用 dump 逐键 diff 核对）。
// 2026-10-10 Skill 重构 S11：前移句收紧（只前移用户自建，点名排除六个内置；第一版
//   实测把 html-authoring 也前移，m6 真机 run3 空转）⇒ run1 步 systemHash 再变
//  （bbea0b88→cace98c5）+ 首步 triple[0]/[2] 变；其余逐项 UNCHANGED（同上边界）。
// 2026-10-11 P4：html-authoring manifest 加"审核"触发词（R-T2 真机暴露选路缺口）
//   ⇒ 仅 run1 步 systemHash 变（cace98c5→ee6469d3）+ 首步 triple[0]/[2] 变；runN 步
//   systemHash、perStepToolsHashes、toolKeys、activations、行为计数逐项 UNCHANGED
//   （M9_DUMP_GOLDEN=1 dump 后全字段 diff 核对）。
// 2026-10-13 ask_user 空卡教训：description 加"options 与 allow_free_text 至少其一为真"硬要求
//   ⇒ 仅 perStepToolsHashes + 首步 triple[1..2] 变（ask_user 是 BASE 常驻，run1/runN 全含它）；
//   perStepSystemHashes、toolKeys、activations、assistant(2)/done(1) 逐项 UNCHANGED。
//   交叉自洽（已验）：首步 toolsHash `22bba1d1…` == order S1/S4；batch run2 `cff861d4…`==S5、
//   learning run2 `55fefbdc…`==S3、recap run2 `3034e855…`==S0/S7。两条独立锁互相印证。
// 2026-10-30（V15 软链接）：map 组 +1（`create_link_node`）+ create_node/delete_node inputSchema 加参
//   ⇒ 仅 perStepToolsHashes + 首步 triple[1..2] 变；perStepSystemHashes、assistant(2)/done(1)、
//   activations、toolStarts 逐项 UNCHANGED（bake 脚本已做行为面逐项断言，不一致即停）。
//   交叉自洽（已验）：首步 toolsHash `35d1c062…` == order S1/S4；batch run2 `b023e54a…`==S5、
//   learning run2 `2800cec8…`==S3。M9_DUMP_GOLDEN=1 在 dev 上实跑核对。
// ---------------------------------------------------------------------------

// 2026-10-30（V15 review C1 名单制）：`delete_node.force` union 化（inputSchema 变）
//   ⇒ 仅 perStepToolsHashes + 首步 triple[1..2] 变；其余逐项 UNCHANGED（dump 逐键 diff 已核对：
//   system/keys/activations/assistant/done/toolStarts 全同；交叉 batch run2==order S5、
//   learning run2==order S3，两条独立锁互相印证）。
// 2026-10-30 引用卡片选路修复（create_link_node/create_node description 加触发词与互斥句）：
//   仅 perStepToolsHashes + 首步 triple[1..2] 变；其余逐项 UNCHANGED（bake 脚本已做行为面逐项断言，
//   不一致即停）；交叉 batch run2==order S5、learning run2==order S3，两条独立锁互相印证。
// 2026-11-05：batch Skill 指导混合 DAG/主 Agent 节点操作，start_batch 描述补充原始请求保真；mock dump 确认只更新受影响 hash 金标。
// mock 实跑逐项核对：三条路径的激活、工具调用、assistant/done 计数不变；仅 batch 执行轮增加该工具。
const GOLDEN: Record<string, Evidence> = {
  batch: {"perStepSystemHashes":["44a5396d0ff3389c621317f22e860f2c4049bfeb3eb4e92af6ac2fa95d111f55","44a5396d0ff3389c621317f22e860f2c4049bfeb3eb4e92af6ac2fa95d111f55","a74ca39de67de1f03161ef52b59f88a8564fbbd9c1a43e72683295b0252fd6f1","a74ca39de67de1f03161ef52b59f88a8564fbbd9c1a43e72683295b0252fd6f1"],"perStepToolsHashes":["dc0091392695b73f1ef7dce206a6b590b74484bcb5399a5d4efdd710f54454ee","dc0091392695b73f1ef7dce206a6b590b74484bcb5399a5d4efdd710f54454ee","b643cb50341c2561aa7d6f553cea2f30d28bf67c1fecb41f711772763e2cfebc","b643cb50341c2561aa7d6f553cea2f30d28bf67c1fecb41f711772763e2cfebc"],"firstStepTriple":["44a5396d0ff3389c621317f22e860f2c4049bfeb3eb4e92af6ac2fa95d111f55","dc0091392695b73f1ef7dce206a6b590b74484bcb5399a5d4efdd710f54454ee","2b119ae7b7c34d2f559a010c511362cf2d891ae3aabff8b8f0f302d38da5a577"],"toolKeysByStep":[["create_node","update_mastery","update_status","search_nodes","move_node","add_relation","delete_node","create_link_node","update_node","merge_nodes","combine_pages","add_intermediate_node","get_node","record_progress","lookup_manual","get_profile","update_student_profile","set_concept_mastery","clear_concept_mastery","ask_user","get_learning_prerequisites","search_knowledge","selfcheck_run","archive_page","adopt_page","backfill_binding","activate_skill"],["create_node","update_mastery","update_status","search_nodes","move_node","add_relation","delete_node","create_link_node","update_node","merge_nodes","combine_pages","add_intermediate_node","get_node","record_progress","lookup_manual","get_profile","update_student_profile","set_concept_mastery","clear_concept_mastery","ask_user","get_learning_prerequisites","search_knowledge","selfcheck_run","archive_page","adopt_page","backfill_binding","activate_skill"],["create_node","update_mastery","update_status","search_nodes","move_node","add_relation","delete_node","create_link_node","update_node","merge_nodes","combine_pages","add_intermediate_node","get_node","record_progress","lookup_manual","get_profile","update_student_profile","set_concept_mastery","clear_concept_mastery","ask_user","get_learning_prerequisites","search_knowledge","start_batch","query_batch","cancel_batch","list_batches","resume_batch_handoff"],["create_node","update_mastery","update_status","search_nodes","move_node","add_relation","delete_node","create_link_node","update_node","merge_nodes","combine_pages","add_intermediate_node","get_node","record_progress","lookup_manual","get_profile","update_student_profile","set_concept_mastery","clear_concept_mastery","ask_user","get_learning_prerequisites","search_knowledge","start_batch","query_batch","cancel_batch","list_batches","resume_batch_handoff"],[],[]],"activations":["batch"],"assistantCount":2,"toolStarts":["activate_skill","start_batch"],"doneCount":1},
  learning: {"perStepSystemHashes":["44a5396d0ff3389c621317f22e860f2c4049bfeb3eb4e92af6ac2fa95d111f55","44a5396d0ff3389c621317f22e860f2c4049bfeb3eb4e92af6ac2fa95d111f55","7d1201a7cba8aafb4c0e6eaed4937b2c1b670ba135a41b89f65ec4478fc4305d","7d1201a7cba8aafb4c0e6eaed4937b2c1b670ba135a41b89f65ec4478fc4305d"],"perStepToolsHashes":["dc0091392695b73f1ef7dce206a6b590b74484bcb5399a5d4efdd710f54454ee","dc0091392695b73f1ef7dce206a6b590b74484bcb5399a5d4efdd710f54454ee","2e8d1b30381703d97c91efa93239ae1983cefb3c0041628b3187e71f539c43ee","2e8d1b30381703d97c91efa93239ae1983cefb3c0041628b3187e71f539c43ee"],"firstStepTriple":["44a5396d0ff3389c621317f22e860f2c4049bfeb3eb4e92af6ac2fa95d111f55","dc0091392695b73f1ef7dce206a6b590b74484bcb5399a5d4efdd710f54454ee","19417de2b32c078d4b8cb7428e18460187c22215aca76813c4f672cade7db2f0"],"toolKeysByStep":[["create_node","update_mastery","update_status","search_nodes","move_node","add_relation","delete_node","create_link_node","update_node","merge_nodes","combine_pages","add_intermediate_node","get_node","record_progress","lookup_manual","get_profile","update_student_profile","set_concept_mastery","clear_concept_mastery","ask_user","get_learning_prerequisites","search_knowledge","selfcheck_run","archive_page","adopt_page","backfill_binding","activate_skill"],["create_node","update_mastery","update_status","search_nodes","move_node","add_relation","delete_node","create_link_node","update_node","merge_nodes","combine_pages","add_intermediate_node","get_node","record_progress","lookup_manual","get_profile","update_student_profile","set_concept_mastery","clear_concept_mastery","ask_user","get_learning_prerequisites","search_knowledge","selfcheck_run","archive_page","adopt_page","backfill_binding","activate_skill"],["create_node","update_mastery","update_status","search_nodes","move_node","add_relation","delete_node","create_link_node","update_node","merge_nodes","combine_pages","add_intermediate_node","get_node","record_progress","lookup_manual","get_profile","update_student_profile","set_concept_mastery","clear_concept_mastery","ask_user","get_learning_prerequisites","search_knowledge","decompose_learning_goal","probe_concept_mastery","assess_probe_answers","create_learning_plan","update_learning_plan","advance_learning_plan","get_learning_plan","list_learning_plans","freeze_plan_for_build","list_pending_decisions","confirm_plan_build","activate_skill"],["create_node","update_mastery","update_status","search_nodes","move_node","add_relation","delete_node","create_link_node","update_node","merge_nodes","combine_pages","add_intermediate_node","get_node","record_progress","lookup_manual","get_profile","update_student_profile","set_concept_mastery","clear_concept_mastery","ask_user","get_learning_prerequisites","search_knowledge","decompose_learning_goal","probe_concept_mastery","assess_probe_answers","create_learning_plan","update_learning_plan","advance_learning_plan","get_learning_plan","list_learning_plans","freeze_plan_for_build","list_pending_decisions","confirm_plan_build","activate_skill"],[],[]],"activations":["learning"],"assistantCount":2,"toolStarts":["activate_skill","create_learning_plan"],"doneCount":1},
  recap: {"perStepSystemHashes":["44a5396d0ff3389c621317f22e860f2c4049bfeb3eb4e92af6ac2fa95d111f55","44a5396d0ff3389c621317f22e860f2c4049bfeb3eb4e92af6ac2fa95d111f55","a5444e544e7069822ee50f86f1bb06c1613b874fe59c2a49eb17f7838ca9a8b9","a5444e544e7069822ee50f86f1bb06c1613b874fe59c2a49eb17f7838ca9a8b9","a5444e544e7069822ee50f86f1bb06c1613b874fe59c2a49eb17f7838ca9a8b9"],"perStepToolsHashes":["dc0091392695b73f1ef7dce206a6b590b74484bcb5399a5d4efdd710f54454ee","dc0091392695b73f1ef7dce206a6b590b74484bcb5399a5d4efdd710f54454ee","08842cdf4bae95906831751fe7a0591dd2aef7473468661828922aefc116b3f2","08842cdf4bae95906831751fe7a0591dd2aef7473468661828922aefc116b3f2","08842cdf4bae95906831751fe7a0591dd2aef7473468661828922aefc116b3f2"],"firstStepTriple":["44a5396d0ff3389c621317f22e860f2c4049bfeb3eb4e92af6ac2fa95d111f55","dc0091392695b73f1ef7dce206a6b590b74484bcb5399a5d4efdd710f54454ee","03cc76abc4ba3e341815e6cc6f1002a4513f2152910fea4c87f6db8374444718"],"toolKeysByStep":[["create_node","update_mastery","update_status","search_nodes","move_node","add_relation","delete_node","create_link_node","update_node","merge_nodes","combine_pages","add_intermediate_node","get_node","record_progress","lookup_manual","get_profile","update_student_profile","set_concept_mastery","clear_concept_mastery","ask_user","get_learning_prerequisites","search_knowledge","selfcheck_run","archive_page","adopt_page","backfill_binding","activate_skill"],["create_node","update_mastery","update_status","search_nodes","move_node","add_relation","delete_node","create_link_node","update_node","merge_nodes","combine_pages","add_intermediate_node","get_node","record_progress","lookup_manual","get_profile","update_student_profile","set_concept_mastery","clear_concept_mastery","ask_user","get_learning_prerequisites","search_knowledge","selfcheck_run","archive_page","adopt_page","backfill_binding","activate_skill"],["create_node","update_mastery","update_status","search_nodes","move_node","add_relation","delete_node","create_link_node","update_node","merge_nodes","combine_pages","add_intermediate_node","get_node","record_progress","lookup_manual","get_profile","update_student_profile","set_concept_mastery","clear_concept_mastery","ask_user","get_learning_prerequisites","search_knowledge","search_content"],["create_node","update_mastery","update_status","search_nodes","move_node","add_relation","delete_node","create_link_node","update_node","merge_nodes","combine_pages","add_intermediate_node","get_node","record_progress","lookup_manual","get_profile","update_student_profile","set_concept_mastery","clear_concept_mastery","ask_user","get_learning_prerequisites","search_knowledge","search_content"],["create_node","update_mastery","update_status","search_nodes","move_node","add_relation","delete_node","create_link_node","update_node","merge_nodes","combine_pages","add_intermediate_node","get_node","record_progress","lookup_manual","get_profile","update_student_profile","set_concept_mastery","clear_concept_mastery","ask_user","get_learning_prerequisites","search_knowledge","search_content"],[],[]],"activations":["recap"],"assistantCount":2,"toolStarts":["activate_skill","create_node"],"doneCount":1},
};
