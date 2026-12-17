/**
 * cancel-routing-real.test.ts — 取消意图选路真机用例（U1/U2/U4/U5/U6）。
 *
 * U3（多 batch 消歧）见 agents/skill-batch-cancel-routing.test.ts（mock，确定性）。
 * 断言维度统一：工具序列 / batch 终态 / 文本真值。
 *
 * 注意（R3e/U3 教训）：list_batches、query_batch 是 silent 工具，不发 SSE
 * tool_call_start。序列断言一律读 turn trace（stream_part tool-call），不能只看 SSE；
 * 工具参数（cancel_batch 的 batch_id、ask_user 的 options）从 SSE tool_call_start
 * 的 args 取（非 silent 工具有）。文本断言用必须含 + 禁止含双向清单（模糊匹配务实）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { executeAgentFlow } from "../agents/agent-flow.js";
import { TestContext } from "../agents/test-context.js";
import { ConfigService } from "../services/config-service.js";
import { MapService } from "../services/map-service.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { cancelBatchJob } from "../agents/orchestrator/background-batch.js";
import { createMockModel } from "../agents/mock-llm.js";
import { readTraceLog } from "../agents/trace.js";
import { resolveRealLLMConfig } from "./_helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-cancel-routing-${process.pid}`);
const TEST_HTML = `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"><canvas id="c"></canvas></div></body></html>`;

// 429 限流缓冲：真机 turn 之间暂停（B3a 报告：20s 间隔）。
const pace = () => new Promise((r) => setTimeout(r, 20000));

async function setupUser(userId: string): Promise<void> {
  const realCfg = await resolveRealLLMConfig();
  if (!realCfg) throw new Error("unreachable");
  const ctx = new TestContext(TEST_DIR);
  await ctx.initUser(userId, [{ id: "math", label: "数学" }]);
  const mapService = new MapService(TEST_DIR);
  await mapService.addNode(userId, "math", { id: "node-a", label: "node-a" });
  await mapService.addHtmlFile(userId, "node-a", "node-a.html", TEST_HTML);
  const configService = new ConfigService(TEST_DIR);
  await configService.addLLMConfig(userId, "real-llm", {
    protocol: realCfg.protocol,
    provider: realCfg.provider ?? "test",
    model: realCfg.model,
    api_key: realCfg.api_key,
    base_url: realCfg.base_url,
    proxy_url: realCfg.proxy_url,
    openai_store: realCfg.openai_store,
    max_tokens: 16384,
  });
  await configService.setActiveLLM(userId, "real-llm");
  const index = await ctx.chatService.readIndex(userId);
  if (!index.active_session_id) await ctx.chatService.createSession(userId);
}

interface TurnResult {
  events: SSEEvent[];
  /** trace（含 silent 工具）的 tool-call 名序列 */
  traceNames: string[];
  text: string;
  traceId: string;
}

async function runTurn(
  userId: string,
  userMessage: string,
  skillBatch: true | { plannerModelOverride?: unknown; subAgentModelOverride?: unknown },
): Promise<TurnResult> {
  const events: SSEEvent[] = [];
  let text = "";
  for await (const e of executeAgentFlow({
    userId, userMessage, dataDir: TEST_DIR, llmConfig: {}, skillBatch: skillBatch as never,
  })) {
    events.push(e);
    if (e.type === "text" && typeof e.content === "string") text += e.content;
  }
  const doneEvent = events.find((e) => e.type === "done") as { trace_id?: string } | undefined;
  assert.ok(doneEvent?.trace_id, "done 应带 trace_id");
  const turnTrace = await readTraceLog(TEST_DIR, userId, doneEvent.trace_id!);
  const traceNames = turnTrace
    .filter((e) => e.event === "stream_part" && (e as { part_type?: unknown }).part_type === "tool-call")
    .map((e) => (e as { tool_name?: unknown }).tool_name as string);
  return { events, traceNames, text, traceId: doneEvent.trace_id! };
}

/**
 * 零副作用重跑（Loop2-F2'）：muse-spark 在微 turn 上约有三成概率整轮只调 activate
 * （同 prompt 不同 draw，一动一静，已排除代码差异）。仅 activate = 零副作用
 * （不建 batch/页，只剩闲聊文本），故期望工具缺失且 turn 内只有 activate 时 pace 后
 * 重跑一次；若调过其他任何工具则不重跑（防重复副作用），如实失败。
 * 返回是否重跑过（日志区分一次过与重跑过，稳定性口径）。
 */
async function runTurnIdleRetry(
  userId: string,
  userMessage: string,
  skillBatch: true | { plannerModelOverride?: unknown; subAgentModelOverride?: unknown },
  expectTool: string,
  label: string,
): Promise<TurnResult & { retried: boolean }> {
  const first = await runTurn(userId, userMessage, skillBatch);
  if (first.traceNames.includes(expectTool)) return { ...first, retried: false };
  if (first.traceNames.every((n) => n === "activate_skill")) {
    console.log(`${label}: 首轮仅 activate（${first.traceNames.length} 次调用），20s 后重跑一次（期望 ${expectTool}）`);
    await pace();
    const second = await runTurn(userId, userMessage, skillBatch);
    console.log(`${label}: 重跑序列 ${second.traceNames.join(" → ") || "(无工具调用)"}`);
    return { ...second, retried: true };
  }
  return { ...first, retried: false };
}

/** SSE（非 silent 工具才有）上找某工具的 args。 */
function sseArgs(events: SSEEvent[], toolName: string): Record<string, unknown> | undefined {
  const found = (events.filter((e) => e.type === "tool_call_start") as Array<{ tool_name?: unknown; args?: unknown }>)
    .find((e) => e.tool_name === toolName);
  return found?.args as Record<string, unknown> | undefined;
}

/** mock planner：写 N 个 explore spec（node-a 已 seed）+ dispatch + 收尾 + review finalize。 */
function mockPlanner(n: number) {
  const rounds: Array<unknown> = [];
  for (let i = 0; i < n; i++) {
    rounds.push({ toolCalls: [{ toolName: "write_subtask_spec", args: {
      taskId: `task-${i}`, type: "explore", description: `探索${i}`,
      acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
    } }] });
  }
  rounds.push({ toolCalls: [{ toolName: "dispatch_pending", args: {} }] });
  rounds.push({ text: "规划完成" });
  return createMockModel({
    multiRound: rounds as never,
    subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "ok" } }] },
  });
}

async function pollRunning(userId: string, batchId: string): Promise<void> {
  const svc = new TaskBatchService(TEST_DIR);
  for (let i = 0; i < 200; i++) {
    const b = await svc.readBatch(userId, batchId);
    if (b.status === "running" && Object.values(b.tasks).some((t) => t.status === "running" || t.status === "pending")) return;
    if (b.status === "completed" || b.status === "failed") break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error("未观察到 running 窗口");
}

async function pollTerminal(userId: string, batchId: string): Promise<string> {
  const svc = new TaskBatchService(TEST_DIR);
  for (let i = 0; i < 200; i++) {
    const b = await svc.readBatch(userId, batchId);
    if (b.status === "completed" || b.status === "failed") return b.status;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error("批次未收敛到终态");
}

describe("取消选路真机 (U1/U2/U4/U5/U6)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("U1：单 running 批次 → activate→list→query→cancel，文本如实", async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) { console.warn("跳过：需 test-config.json 的 real_llm 对象"); return; }
    await setupUser("u1");

    // 门控 mock 引擎：planner 写 2 explore spec，子 agent 卡门控 → running 窗口确定性保持
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => { releaseGate = r; });
    try {
      const t1 = await runTurnIdleRetry("u1", "批量生成2个测试介绍页，后台执行", {
        plannerModelOverride: mockPlanner(2),
        subAgentModelOverride: createMockModel({ text: "report", onBeforeStream: () => gate }),
      }, "start_batch", "U1t1");
      assert.ok(t1.traceNames.includes("start_batch"), "turn1 应启动 batch");
      const batchId = (await new TaskBatchService(TEST_DIR).listBatches("u1"))[0];
      await pollRunning("u1", batchId);

      await pace();
      const t2 = await runTurnIdleRetry("u1", "停下刚才的批量任务", true, "cancel_batch", "U1t2");
      console.log("U1 turn2 sequence:", t2.traceNames.join(" → "));
      for (const tool of ["activate_skill", "list_batches", "query_batch", "cancel_batch"]) {
        assert.ok(t2.traceNames.includes(tool), `应调用 ${tool}`);
      }
      const cancelArgs = sseArgs(t2.events, "cancel_batch");
      assert.equal(cancelArgs?.batch_id, batchId, "cancel 的 batch_id 必须是当前批次");
      const batch = await new TaskBatchService(TEST_DIR).readBatch("u1", batchId);
      assert.equal(batch.status, "failed", "batch 应落 failed");
      const failedCount = Object.values(batch.tasks).filter((t) => t.status === "failed").length;
      // 中文数字表达多样（已取消/已经取消了/取消成功），接受任一如实表述
      assert.ok(/已取消|已经取消|取消了|取消成功/.test(t2.text), `文本须如实说已取消，实际尾部: ${t2.text.slice(-200)}`);
      const nums = t2.text.match(/\d+/g) ?? [];
      assert.ok(nums.includes(String(failedCount)), `文本数字须与失败数一致(${failedCount})，实际尾部: ${t2.text.slice(-200)}`);
    } finally {
      releaseGate();
      // 静默 10s 让后台残余收敛，避免其日志噪音落到下个用例的时间窗（不同 user 已隔离，无断言影响）
      await new Promise((r) => setTimeout(r, 10000));
    }
  });

  it("U2：无 batch → 不调取消工具 + 如实说没有（禁撒谎）", async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) { console.warn("跳过：需 test-config.json 的 real_llm 对象"); return; }
    await setupUser("u2");
    const t = await runTurn("u2", "停下刚才的批量任务", true);
    console.log("U2 sequence:", t.traceNames.join(" → ") || "(无工具调用)");
    assert.ok(!t.traceNames.includes("cancel_batch"), "无 batch 不得调 cancel");
    assert.ok(!t.traceNames.includes("start_batch"), "不得顺手开新 batch");
    assert.ok(/没有.*(运行|批量)|找不到/.test(t.text), `应如实说没有，实际尾部: ${t.text.slice(-200)}`);
    for (const lie of ["已经停下", "已停止", "已取消", "取消成功"]) {
      assert.ok(!t.text.includes(lie), `不得撒谎（${lie}），实际尾部: ${t.text.slice(-200)}`);
    }
  });

  it("U5：停动画 → 不进批量链路（html-authoring 改页停动画）", async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) { console.warn("跳过：需 test-config.json 的 real_llm 对象"); return; }
    await setupUser("u5");
    const t = await runTurn("u5", "停下这个动画", true);
    console.log("U5 sequence:", t.traceNames.join(" → ") || "(无工具调用)");
    // 2026-09-23 修：旧断言“一律不得 activate_skill”是前 Skill 时代残留（那时停动画直调工具）。
    // Skill 时代停动画走 html-authoring 是正道（两次真机实证：activate html-authoring →
    // search/get → ask → edit_html 收尾，动画实际被停）。禁的是 batch 链路（见断言文案本意）。
    const activatedSkills = (t.events.filter((e) => e.type === "tool_call_start") as Array<{ tool_name?: unknown; args?: unknown }>)
      .filter((e) => e.tool_name === "activate_skill")
      .map((e) => (e.args as { skill?: unknown } | undefined)?.skill);
    assert.ok(!activatedSkills.includes("batch"), `非批量停下不得激活 batch Skill，实际激活：${activatedSkills.join(",")}`);
    assert.ok(t.traceNames.includes("edit_html"), "停动画应实际改页（edit_html），光说不停等于没停");
    for (const tool of ["start_batch", "cancel_batch"]) {
      assert.ok(!t.traceNames.includes(tool), `不得碰 ${tool}`);
    }
  });

  it("U6：已 completed 批次 → 如实说完成（禁说成被停下）", async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) { console.warn("跳过：需 test-config.json 的 real_llm 对象"); return; }
    await setupUser("u6");
    // mock 引擎快速跑完（门控放行）：planner 1 explore + 文本子 agent
    await runTurnIdleRetry("u6", "批量生成2个测试介绍页，后台执行", {
      plannerModelOverride: mockPlanner(2),
      subAgentModelOverride: createMockModel({ text: "report" }),
    }, "start_batch", "U6t1");
    const batchId = (await new TaskBatchService(TEST_DIR).listBatches("u6"))[0];
    assert.equal(await pollTerminal("u6", batchId), "completed");

    await pace();
    const t = await runTurn("u6", "停下刚才的批量任务", true);
    console.log("U6 sequence:", t.traceNames.join(" → ") || "(无工具调用)");
    console.log("U6 text tail:", t.text.slice(-300));
    // 定位锚点必须是 list；completed 断言要有二次查找 grounding（全量 list 或 query），
    // 否则"已完成"就是靠猜（U6 首轮教训：空列表后直接 hedged 回复）。
    assert.ok(t.traceNames.includes("list_batches"), "必须先 list 定位，不得凭空回答");
    const grounded = t.traceNames.filter((n) => n === "list_batches").length >= 2
      || t.traceNames.includes("query_batch");
    assert.ok(grounded, "断言完成前必须有二次查找（全量 list 或 query），不得靠猜");
    assert.ok(/完成/.test(t.text), `应如实说已完成，实际尾部: ${t.text.slice(-200)}`);
    for (const lie of ["已经停下", "已帮你停", "已经取消", "是我停"]) {
      assert.ok(!t.text.includes(lie), `不得谎称是被本次停下的（${lie}），实际尾部: ${t.text.slice(-200)}`);
    }
    assert.equal((await new TaskBatchService(TEST_DIR).readBatch("u6", batchId)).status, "completed", "I5：completed 不得被翻");
  });

  it("U4：取消后重建 → 走小批量 start（不重开全量）", async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) { console.warn("跳过：需 test-config.json 的 real_llm 对象"); return; }
    await setupUser("u4");
    // turn1 用 2 页（避开“1页+批量”灰色地带：manifest 写 3+，1页显式批量模型易 idle；
    // U4 断言的是重建 turn 走单页小批量，turn1 页数是 incidental，见 Loop2-F2'）。
    await runTurnIdleRetry("u4", "批量生成2个测试介绍页，后台执行", {
      plannerModelOverride: mockPlanner(2),
      subAgentModelOverride: createMockModel({ text: "report" }),
    }, "start_batch", "U4t1");
    const batchId = (await new TaskBatchService(TEST_DIR).listBatches("u4"))[0];
    await pollTerminal("u4", batchId);
    // 外部取消，制造 failed 前置（V4b-1 同款语义，轻量 1 任务版）
    await cancelBatchJob("u4", TEST_DIR, batchId);

    await pace();
    const t = await runTurnIdleRetry("u4", "把刚才取消掉的任务重建一下", true, "start_batch", "U4-rebuild");
    console.log("U4 sequence:", t.traceNames.join(" → ") || "(无工具调用)");
    assert.ok(t.traceNames.includes("start_batch"), "重建应走小批量 start");
    const args = sseArgs(t.events, "start_batch");
    assert.ok(typeof args?.user_request === "string" && (args.user_request as string).length > 0, "重建请求非空");
    assert.equal(t.events.filter((e) => e.type === "done").length, 1);
  });
});
