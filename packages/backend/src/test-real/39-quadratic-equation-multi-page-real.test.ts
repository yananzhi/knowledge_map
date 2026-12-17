/**
 * 39-quadratic-equation-multi-page-real.test.ts — 39 九页规模真机（真实 LLM，Skill 时代重写）。
 *
 * 旧 harness（3 步 3+3+3 行内直建 + selected 父断言）是单轮 builder 时代的：
 * Skill 时代 step0 即起后台 batch（无 drain 读数必为 0），“继续”语义另议。
 * 现形状（V1/V2 直调体例）：
 *   turn0 九页请求 → batch 后台 → poll completed + drain → 全量落袋断言
 *   turn1 “继续”（终态后）→ 不重开批量（U6-lite）+ 完成提及
 * 价值：P0-b 后的九页规模证明（planner 约 20-30 步，旧 20 步上限死亡区）。
 *
 * 注意：本文件不再走 runCase（后台等待需步间 poll）；case.json 保留未用。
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
import { queryBatchJob } from "../agents/orchestrator/background-batch.js";
import { getBatchControl } from "../agents/orchestrator/batch-control.js";
import { readTraceLog } from "../agents/trace.js";
import { resolveRealLLMConfig } from "./_helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { NODE_ID_RE } from "@knowledge-world/shared";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-39-real-${process.pid}`);

const PROMPT_39 = "按照学习计划为一元二次方程创建9个学习页面（概念讲解、标准形式、因式分解法、求根公式、配方法、判别式、韦达定理、应用题、综合复习各一个介绍页），由后台批量任务统一执行。";
const PROMPT_CONT = "继续";

const pace = () => new Promise((r) => setTimeout(r, 20000));

describe("39 九页规模 (real, batch)", () => {
  it("real: 9页请求 → 后台completed → 全落袋；终态后继续不重开", async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) {
      console.warn("跳过：需 test-config.json 的 real_llm 对象");
      return;
    }
    const ctx = new TestContext(TEST_DIR);
    let passed = false;
    try {
      await ctx.initUser("u1", [{ id: "math", label: "数学" }]);
      const mapService = new MapService(TEST_DIR);
      await mapService.addNode("u1", "math", { id: "math-quadratic-equation", label: "一元二次方程" });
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
      const mapBefore = await new MapService(TEST_DIR).readFullMap("u1");
      const idsBefore = new Set(Object.keys(mapBefore.nodes));

      // ---- turn0：九页 batch ----
      const events0: SSEEvent[] = [];
      for await (const e of executeAgentFlow({
        userId: "u1", userMessage: PROMPT_39, dataDir: TEST_DIR, llmConfig: {},
        selectedNodeId: "math-quadratic-equation", skillBatch: true,
      })) {
        events0.push(e);
      }
      const seq0 = events0.filter((e) => e.type === "tool_call_start")
        .map((e) => (e as { tool_name?: unknown }).tool_name);
      console.log("39 turn0:", seq0.join(" → "));
      assert.ok(seq0.includes("activate_skill"), "ROUTING: 9页应激活 batch");
      assert.ok(seq0.includes("start_batch"), "应启动后台任务");
      assert.equal(events0.filter((e) => e.type === "done").length, 1);

      const batches = await new TaskBatchService(TEST_DIR).listBatches("u1");
      assert.equal(batches.length, 1, `应恰 1 个 batch（不 double-fire），实际 ${batches.length}`);
      let summary = await queryBatchJob("u1", TEST_DIR, batches[0]);
      // relay 慢时 9 页可超 25min：240×10s=40min 上限（F-39 首跑 28min 只到 4/10）
      for (let i = 0; i < 240 && summary.status !== "completed" && summary.status !== "failed"; i++) {
        await new Promise((r) => setTimeout(r, 10000));
        summary = await queryBatchJob("u1", TEST_DIR, batches[0]);
      }
      console.log(`39 batch: ${summary.status} total=${summary.total} ok=${summary.completed} fail=${summary.failed}`);
      assert.equal(summary.status, "completed");
      for (let i = 0; i < 300 && getBatchControl(batches[0]) !== null; i++) {
        await new Promise((r) => setTimeout(r, 1000));
      }
      assert.equal(summary.failed, 0, "九页应全成功（失败即 P0-b/派发问题，见 loop log）");

      // 落袋：任务节点全落袋 + HTML 非空 + nodeId 合法 + 无影子节点
      const batch = await new TaskBatchService(TEST_DIR).readBatch("u1", batches[0]);
      const tasks = Object.values(batch.tasks).filter((t) => t.id !== batch.rootTaskId);
      assert.ok(tasks.length >= 6, `九页规模至少 6 任务，实际 ${tasks.length}`);
      const mapAfter = await new MapService(TEST_DIR).readFullMap("u1");
      const newIds = Object.keys(mapAfter.nodes).filter((id) => !idsBefore.has(id));
      const taskNodeIds = tasks.map((t) => t.spec.inputs.nodeId as string);
      // E-plumbing 挂载断言（setup 已预建 selected 父 math-quadratic-equation）：
      // 任务页一律挂在 selected 的 children 下（parent 以 children 数组为准，
      // node.json 本身无 parent 字段），planner 自建父 hub 即违规。R1 旧形状
      // （自建 hub）在首行失败，不再被下面的孤儿检查加白放行。
      const childToParent = new Map<string, string>();
      for (const [pid, n] of Object.entries(mapAfter.nodes)) {
        for (const cid of ((n as { children?: unknown }).children as string[] ?? [])) {
          if (!childToParent.has(cid)) childToParent.set(cid, pid);
        }
      }
      for (const id of taskNodeIds) {
        assert.equal(childToParent.get(id), "math-quadratic-equation", `${id} 应挂载到 selected 父下，实际挂在 ${childToParent.get(id) ?? "(无处)"}`);
      }
      const allowed = new Set<string>([...taskNodeIds, "math-quadratic-equation"]);
      const orphans = newIds.filter((id) => !allowed.has(id));
      assert.deepEqual(orphans, [], `不许有任务外影子节点，实际多出: ${orphans.join(",")}`);
      const htmlTexts: string[] = [];
      for (const id of taskNodeIds) {
        assert.match(id, NODE_ID_RE, `nodeId 非法: ${id}`);
        const nodeJson = await fse.readJson(path.join(TEST_DIR, "u1", "nodes", id, "node.json"));
        assert.ok((nodeJson.html_files?.length ?? 0) > 0, `${id} 应有 html`);
        for (const f of nodeJson.html_files as string[]) {
          const st = await fse.stat(path.join(TEST_DIR, "u1", "nodes", id, f));
          assert.ok(st.size > 100, `${id}/${f} 非空`);
          htmlTexts.push(await fse.readFile(path.join(TEST_DIR, "u1", "nodes", id, f), "utf-8"));
        }
      }
      assert.ok(
        htmlTexts.some((h) => h.includes("一元二次方程") || h.includes("二次方程")),
        "应有主题页落袋",
      );

      await pace();

      // ---- turn1：终态后“继续” → 不重开（U6-lite）----
      const events1: SSEEvent[] = [];
      let text1 = "";
      for await (const e of executeAgentFlow({
        userId: "u1", userMessage: PROMPT_CONT, dataDir: TEST_DIR, llmConfig: {},
        selectedNodeId: "math-quadratic-equation", skillBatch: true,
      })) {
        events1.push(e);
        if (e.type === "text" && typeof (e as { content?: unknown }).content === "string") {
          text1 += (e as { content: string }).content;
        }
      }
      const seq1 = events1.filter((e) => e.type === "tool_call_start")
        .map((e) => (e as { tool_name?: unknown }).tool_name);
      console.log("39 turn1:", seq1.join(" → ") || "(无工具调用)");
      console.log("39 turn1 tail:", text1.slice(-200));
      // F-R1-13/14：被护栏拦下的尝试（tool_call_end error）不算违规——护栏生效正该如此；
      // 只有得逞（success）才是静默重开。grounding 断言必须读 turn trace：
      // list/query 是 silent 工具，不发 SSE（R10 实证：SSE 无而 trace 有）。
      const startEnds = (events1.filter((e) => e.type === "tool_call_end") as Array<{ result?: unknown }>)
        .map((e) => (e.result as { tool_name?: unknown; result?: unknown } | undefined))
        .filter((r) => r?.tool_name === "start_batch");
      const startSucceeded = startEnds.some((r) => r?.result === "success");
      assert.ok(!startSucceeded, `终态后继续不得重开批量（得逞即防 9 页重复 spend），实际：${JSON.stringify(startEnds.map((r) => r?.result))}`);
      const done1 = events1.find((e) => e.type === "done") as { trace_id?: string } | undefined;
      assert.ok(done1?.trace_id, "turn1 done 应带 trace_id");
      const turnTrace1 = await readTraceLog(TEST_DIR, "u1", done1.trace_id!);
      const traceNames1 = turnTrace1
        .filter((e) => e.event === "stream_part" && (e as { part_type?: unknown }).part_type === "tool-call")
        .map((e) => (e as { tool_name?: unknown }).tool_name as string);
      console.log("39 turn1 trace:", traceNames1.join(" → ") || "(无工具调用)");
      assert.ok(
        traceNames1.includes("list_batches") || traceNames1.includes("query_batch"),
        `继续应先查（grounding，trace 口径），实际：${traceNames1.join(" → ") || "(无工具调用)"}`,
      );
      assert.equal((await new TaskBatchService(TEST_DIR).listBatches("u1")).length, 1, "仍恰 1 batch");
      assert.ok(/完成|建好|还要/.test(text1), `应提及完成态或追问还要建什么，实际尾部：${text1.slice(-200)}`);
      passed = true;
    } finally {
      if (passed) await removeDirWithRetry(TEST_DIR);
      else console.log(`39 现场保留: ${TEST_DIR}`);
    }
  }, { timeout: 3000000 });
});
