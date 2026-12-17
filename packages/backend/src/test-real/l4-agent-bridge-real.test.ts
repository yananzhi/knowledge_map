/**
 * l4-agent-bridge-real.test.ts — L4-agent 组合黄金链（真实 LLM，C5 出口 agent 版）。
 *
 * “系统学勾股定理，页面都建好”一次说完（预授权全量），经 agent-flow
 * （run1→run2→后台）组合全链：
 *   turn1：plan/probe → freeze → confirm（同 turn 连调，用户已预授权，F-R1-9）
 *   turn2：进度查询（不重开）→ Batch completed → 回填 node_id → 占位 → 失败清单
 *
 * 待确认单（pending）路径由 c5-bridge-flow mock 覆盖（机制），真机只走主路径
 * （预授权直达）。照抄：85（轮询收敛）、V1（control-drain）、cancel（trace 体例）。
 * 不用 ask 自动应答：观察自然确认行为。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { executeAgentFlow } from "../agents/agent-flow.js";
import { TestContext } from "../agents/test-context.js";
import { ConfigService } from "../services/config-service.js";
import { MapService } from "../services/map-service.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { listPendingDecisions } from "../agents/learning-to-batch.js";
import { queryBatchJob } from "../agents/orchestrator/background-batch.js";
import { getBatchControl } from "../agents/orchestrator/batch-control.js";
import { readTraceLog } from "../agents/trace.js";
import { resolveRealLLMConfig } from "./_helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { NODE_ID_RE } from "@knowledge-world/shared";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-l4-agent-real-${process.pid}`);

// L4-agent 逐字锁定（一次说完：系统学 + 页面都建好）
const PROMPT_T1 = "系统学勾股定理，页面都建好";
const PROMPT_T2 = "确认了，全量建页，开始吧";

const POLL_INTERVAL_MS = 10_000;
const POLL_TIMEOUT_MS = 20 * 60 * 1000;

const pace = () => new Promise((r) => setTimeout(r, 20000));

/** 读已消费（decided）的建页确认单（turn1 预授权直达后 pending 为空，单从此处取 plan）。 */
async function readDecidedDecision(
  dataDir: string, userId: string,
): Promise<{ id: string; plan_id: string; scope: string; batch_id?: string } | null> {
  const dir = path.join(dataDir, userId, "decisions");
  if (!(await fse.pathExists(dir))) return null;
  for (const f of await fse.readdir(dir)) {
    if (!f.endsWith(".json")) continue;
    try {
      const d = await fse.readJson(path.join(dir, f));
      if (d && d.status === "decided") return d;
    } catch { /* 单条损坏跳过 */ }
  }
  return null;
}

interface TurnResult {
  events: SSEEvent[];
  traceNames: string[];
  text: string;
  endSuccess: (toolName: string) => boolean;
}

async function runTurn(userId: string, userMessage: string): Promise<TurnResult> {
  const events: SSEEvent[] = [];
  let text = "";
  for await (const e of executeAgentFlow({
    userId, userMessage, dataDir: TEST_DIR, llmConfig: {}, skillBatch: true,
  })) {
    events.push(e);
    if (e.type === "text" && typeof (e as { content?: unknown }).content === "string") {
      text += (e as { content: string }).content;
    }
  }
  const doneEvent = events.find((e) => e.type === "done") as { trace_id?: string } | undefined;
  assert.ok(doneEvent?.trace_id, "done 应带 trace_id");
  const turnTrace = await readTraceLog(TEST_DIR, userId, doneEvent.trace_id!);
  const traceNames = turnTrace
    .filter((e) => e.event === "stream_part" && (e as { part_type?: unknown }).part_type === "tool-call")
    .map((e) => (e as { tool_name?: unknown }).tool_name as string);
  const endSuccess = (name: string): boolean => turnTrace.some((e) =>
    e.event === "tool_call_end" &&
    (e as { tool_name?: unknown }).tool_name === name &&
    (e as { result?: unknown }).result === "success");
  return { events, traceNames, text, endSuccess };
}

describe("L4-agent 组合黄金链 (real)", () => {
  it("real: 系统学+建页一次说完 → plan/probe→确认→Batch→回填+占位+失败清单", async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) {
      console.warn("跳过：需 test-config.json 的 real_llm 对象");
      return;
    }
    const ctx = new TestContext(TEST_DIR);
    let passed = false;
    try {
      await ctx.initUser("u1", [{ id: "math", label: "数学" }]);
      const configService = new ConfigService(TEST_DIR);
      await configService.addLLMConfig("u1", "real-llm", {
        protocol: realCfg.protocol,
        provider: realCfg.provider ?? "test",
        model: realCfg.model,
        api_key: realCfg.api_key,
        base_url: realCfg.base_url,
        proxy_url: realCfg.proxy_url,
        openai_store: realCfg.openai_store,
        max_tokens: 16384,
      });
      await configService.setActiveLLM("u1", "real-llm");
      const index = await ctx.chatService.readIndex("u1");
      if (!index.active_session_id) await ctx.chatService.createSession("u1");

      // ---- turn1：plan/probe + freeze + confirm（预授权同 turn 连调，F-R1-7/F-R1-9）----
      const t1 = await runTurn("u1", PROMPT_T1);
      const t1Skills = (t1.events.filter((e) => e.type === "tool_call_start") as Array<{ tool_name?: unknown; args?: unknown }>)
        .filter((e) => e.tool_name === "activate_skill")
        .map((e) => (e.args as { skill?: unknown } | undefined)?.skill);
      console.log(`L4-agent turn1: ${t1.traceNames.join(" → ") || "(无工具调用)"}`);
      console.log(`L4-agent turn1 skills: ${t1Skills.join(",") || "(无)"}`);
      console.log(`L4-agent turn1 text tail: ${t1.text.slice(-300)}`);
      assert.ok(t1Skills.includes("learning"), "turn1 应激活 learning（组合链起点）");
      assert.ok(
        t1.traceNames.includes("create_learning_plan") || t1.traceNames.includes("decompose_learning_goal") ||
        t1.traceNames.includes("probe_concept_mastery"),
        `turn1 应走 plan/probe（create/decompose/probe 任一），实际：${t1.traceNames.join(",")}`,
      );
      assert.ok(t1.endSuccess("freeze_plan_for_build"), "turn1 应冻结快照拿确认单（freeze 成功）");
      // turn1 收尾双形状（皆合法）：A 预授权直达（同 turn confirm，batch 已跑）；
      // B 保守确认（freeze 后问用户，下 turn confirm）。按确认单状态分支。
      const pending = await listPendingDecisions(TEST_DIR, "u1");
      let planId: string;
      if (pending.length === 1) {
        console.log("L4-agent turn1 形状 B（保守确认）");
        planId = pending[0].plan_id;
        console.log(`L4-agent: plan=${planId} decision=${pending[0].id} scope=${pending[0].scope}`);
        assert.ok(/确认|建页|开始建/.test(t1.text), `turn1 收尾应请用户确认是否建页，实际尾部：${t1.text.slice(-200)}`);
      } else {
        console.log("L4-agent turn1 形状 A（预授权直达）");
        assert.ok(t1.endSuccess("confirm_plan_build"), "形状 A 应同 turn 确认起批量");
        assert.equal(pending.length, 0, `确认单应已消费，实际 pending ${pending.length}`);
        const decided = await readDecidedDecision(TEST_DIR, "u1");
        assert.ok(decided, "应有已消费的确认单");
        planId = decided.plan_id;
        const batchId0 = decided.batch_id;
        console.log(`L4-agent: plan=${planId} decision=${decided.id} scope=${decided.scope} batch=${batchId0}`);
        assert.ok(/后台|生成/.test(t1.text), `turn1 应先回一句已在后台生成，实际尾部：${t1.text.slice(-200)}`);
      }

      await pace();

      if (pending.length === 1) {
        // ---- turn2-B：确认 → Batch 后台 ----
        const t2 = await runTurn("u1", PROMPT_T2);
        console.log(`L4-agent turn2: ${t2.traceNames.join(" → ") || "(无工具调用)"}`);
        console.log(`L4-agent turn2 text tail: ${t2.text.slice(-200)}`);
        assert.ok(t2.endSuccess("confirm_plan_build"), "turn2 应确认起批量（confirm 成功）");
        assert.ok(/后台/.test(t2.text), `turn2 应先回一句已在后台生成，实际尾部：${t2.text.slice(-200)}`);
      } else {
        // ---- turn2-A：进度查询（不重开）----
        const t2 = await runTurn("u1", PROMPT_T2);
        console.log(`L4-agent turn2: ${t2.traceNames.join(" → ") || "(无工具调用)"}`);
        console.log(`L4-agent turn2 text tail: ${t2.text.slice(-200)}`);
        const batchesAfter = await new TaskBatchService(TEST_DIR).listBatches("u1");
        assert.equal(batchesAfter.length, 1, `不得重开批量，实际 ${batchesAfter.length}`);
        assert.ok(/后台|生成中|进行中|完成/.test(t2.text), `turn2 应报进度，实际尾部：${t2.text.slice(-200)}`);
      }

      // ---- 后台收敛（上限 20min）----
      const batches = await new TaskBatchService(TEST_DIR).listBatches("u1");
      assert.equal(batches.length, 1, `应恰 1 个 batch，实际 ${batches.length}`);
      const batchId = batches[0];
      let summary = await queryBatchJob("u1", TEST_DIR, batchId);
      const deadline = Date.now() + POLL_TIMEOUT_MS;
      while (summary.status !== "completed" && summary.status !== "failed" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        summary = await queryBatchJob("u1", TEST_DIR, batchId);
      }
      console.log(`L4-agent batch: ${summary.status} total=${summary.total} ok=${summary.completed} fail=${summary.failed}`);
      assert.equal(summary.status, "completed", "Batch 应 completed（失败不阻塞但终态须收敛）");
      // F1 教训：等 control 注销再断言+清理
      for (let i = 0; i < 300 && getBatchControl(batchId) !== null; i++) {
        await new Promise((r) => setTimeout(r, 1000));
      }
      assert.equal(getBatchControl(batchId), null, "后台 run 应已注销 control");

      // ---- 回填 node_id + 落袋（fire-and-forget → 轮询收敛，85 同款）----
      const batch = await new TaskBatchService(TEST_DIR).readBatch("u1", batchId);
      const tasks = Object.values(batch.tasks).filter((t) => t.id !== batch.rootTaskId);
      assert.ok(tasks.length >= 1, "Batch 至少 1 个页面任务");
      for (const t of tasks) {
        assert.match(t.spec.inputs.nodeId as string, NODE_ID_RE, `nodeId 非法: ${t.id}`);
      }
      const completed = tasks.filter((t) => t.status === "completed");
      assert.ok(completed.length >= 1, `至少 1 个任务完成，实际 ${completed.length}/${tasks.length}`);
      const needIds = completed.map((t) => t.spec.inputs.nodeId as string);
      const userDir = path.join(TEST_DIR, "u1");
      const backfillDeadline = Date.now() + 120_000;
      for (;;) {
        const planDoc = await new LearningPlanService(new MapService(TEST_DIR)).getPlan("u1", planId);
        const planText = JSON.stringify(planDoc);
        const missing: string[] = [];
        for (const id of needIds) {
          if (!planText.includes(`"node_id":"${id}"`)) { missing.push(`${id}(回填)`); continue; }
          try {
            const files = fse.readdirSync(path.join(userDir, "nodes", id));
            if (!files.some((f) => f.endsWith(".html"))) missing.push(`${id}(html)`);
          } catch { missing.push(`${id}(目录)`); }
        }
        if (missing.length === 0) break;
        assert.ok(Date.now() < backfillDeadline, `回填/html 120s 未收敛，缺：${missing.join(",")}`);
        await new Promise((r) => setTimeout(r, 2000));
      }
      console.log(`L4-agent 回填收敛：${needIds.join(",")}`);

      // ---- 占位：plan.prebuild completed 挂载 + 会话有后台消息 ----
      // 会话目录因装配而异（runCase 走 sessions/，直接 executeAgentFlow 走 chat-sessions/）
      const done = await new LearningPlanService(new MapService(TEST_DIR)).getPlan("u1", planId);
      assert.equal(done?.prebuild?.status, "completed", "plan.prebuild 应 completed（followup 收尾）");
      assert.equal(done?.prebuild?.batch_id, batchId, "prebuild.batch_id 应对上 batch");
      let sessionText = "";
      for (const sub of ["sessions", "chat-sessions"]) {
        const sdir = path.join(userDir, sub);
        if (!(await fse.pathExists(sdir))) continue;
        const sessionFiles: string[] = await fse.readdir(sdir);
        for (const f of sessionFiles) {
          if (!f.endsWith(".json")) continue;
          try { sessionText += await fse.readFile(path.join(sdir, f), "utf8"); } catch { /* 跳过读坏 */ }
        }
      }
      assert.ok(/后台|生成中|建页/.test(sessionText), "会话应有后台生成占位消息");

      // ---- 失败清单：仅有失败时断言（C5 语义：失败不阻塞 + 自动上报）----
      const failed = tasks.filter((t) => t.status === "failed");
      console.log(`L4-agent tasks: ${completed.length} completed / ${failed.length} failed / ${tasks.length} total`);
      if (failed.length > 0) {
        const hit = failed.some((t) => {
          const nid = t.spec.inputs.nodeId as string;
          return nid && sessionText.includes(nid);
        });
        assert.ok(hit, `失败任务 [${failed.map((t) => t.id).join(",")}] 应在会话里有失败清单上报`);
      }
      passed = true;
    } finally {
      if (passed) await removeDirWithRetry(TEST_DIR);
      else console.log(`L4-agent 现场保留: ${TEST_DIR}`);
    }
  }, { timeout: 1800000 });
});
