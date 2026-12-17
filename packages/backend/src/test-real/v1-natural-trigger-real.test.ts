/**
 * v1-natural-trigger-real.test.ts — V1 自然触发基线（真实 LLM，无 hint，6 页）。
 *
 * 设计报告 §2：prompt 不含"批量/后台/任务"任一词，6 个主题介绍页。
 * 期望：模型按 manifest（3 个以上进 batch）自主 activate_skill(batch)→start_batch。
 * 未激活 = ROUTING finding（FAIL 级）；激活后直建 = ORCHESTRATION finding（FAIL 级）。
 * O6（debug 页）与 O7（日志 grep）不在本文件内，Loop 执行时人工取证。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { executeAgentFlow } from "../agents/agent-flow.js";
import { TestContext } from "../agents/test-context.js";
import { ConfigService } from "../services/config-service.js";
import { ChatService } from "../services/chat-service.js";
import { MapService } from "../services/map-service.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { queryBatchJob } from "../agents/orchestrator/background-batch.js";
import { getBatchControl } from "../agents/orchestrator/batch-control.js";
import { readTraceLog } from "../agents/trace.js";
import { resolveRealLLMConfig, isBatchNotifyMessage } from "./_helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { NODE_ID_RE } from "@knowledge-world/shared";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-v1-real-${process.pid}`);

// §2.3 逐字锁定（无 hint 版）
const PROMPT_V1 = "为光合作用、呼吸作用、蒸腾作用、细胞分裂、遗传变异、生态系统六个主题各生成一个介绍页（只要介绍页，不要练习题）。";

const TEST_HTML = `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"><canvas id="c"></canvas></div></body></html>`;

async function setupNode(userId: string, nodeId: string): Promise<void> {
  const mapService = new MapService(TEST_DIR);
  await mapService.addNode(userId, "math", { id: nodeId, label: nodeId });
  await mapService.addHtmlFile(userId, nodeId, `${nodeId}.html`, TEST_HTML);
}

describe("V1 自然触发基线 (real, 无 hint, 6 页)", () => {
  it("real: 6页无hint → 自主激活batch → 后台completed → 6页落袋", async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) {
      console.warn("跳过：需 test-config.json 的 real_llm 对象");
      return;
    }
    const ctx = new TestContext(TEST_DIR);
    let passed = false;
    try {
      await ctx.initUser("u1", [{ id: "math", label: "数学" }]);
      await setupNode("u1", "node-a");
      await setupNode("u1", "node-b");
      await setupNode("u1", "node-c");
      // R3：seed 一顶层 science 学科（V2 同款）。 prompt 是生物主题，只给 math 会逼
      // planner 在"挂错科"与"编造父节点"之间二选一——seed science 给它语义成立的选项；
      // selection 不改变"无 hint 自然触发"的考察（seed 与触发无关）。
      await new MapService(TEST_DIR).addNode("u1", "root", { id: "science", label: "科学" });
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

      // turn
      const t0 = Date.now();
      const events: SSEEvent[] = [];
      let lastText = "";
      for await (const e of executeAgentFlow({
        userId: "u1",
        userMessage: PROMPT_V1,
        dataDir: TEST_DIR,
        llmConfig: {},
        skillBatch: true,
      })) {
        events.push(e);
        if (e.type === "text" && typeof e.content === "string") lastText += e.content;
      }
      const turnMs = Date.now() - t0;

      // O1：工具序列（路由）+ 得逞判定（执行）
      // R3e 精确化：拦截生效后"尝试"（tool_call_start/skill_write_blocked）不算对冲，
      // "得逞"（turn trace 里 tool_call_end success 的 create_node）才算。
      // turn trace 单文件含 run1+run2（traceId 复用），子 agent 另文件，不串台。
      const toolStarts = events.filter((e) => e.type === "tool_call_start")
        .map((e) => (e as { tool_name?: unknown }).tool_name);
      console.log("V1 tool sequence:", toolStarts.join(" → "));
      console.log("V1 assistant text tail:", lastText.slice(-300));
      assert.ok(toolStarts.includes("activate_skill"), "ROUTING: 6页无hint应自主激活batch，未激活即FAIL级finding");
      assert.ok(toolStarts.includes("start_batch"), "run2 应启动后台任务");

      const doneEvent0 = events.find((e) => e.type === "done") as { trace_id?: string } | undefined;
      assert.ok(doneEvent0?.trace_id, "done 应带 trace_id");
      const turnTrace0 = await readTraceLog(TEST_DIR, "u1", doneEvent0.trace_id!);
      const blocked = turnTrace0.filter((e) => e.event === "skill_write_blocked").length;
      if (blocked > 0) console.log(`V1 hedge attempts blocked: ${blocked}（INFO：尝试被拒非事故）`);
      const hedgeSuccess = turnTrace0.filter((e) =>
        e.event === "tool_call_end" &&
        (e as { tool_name?: unknown }).tool_name === "create_node" &&
        (e as { result?: unknown }).result === "success");
      assert.equal(hedgeSuccess.length, 0, "ORCHESTRATION: turn 内不得直接建页得逞（对冲直建）");

      // O10：单 done + 双 assistant
      assert.equal(events.filter((e) => e.type === "done").length, 1, "全局单 done");
      const history = await new ChatService(TEST_DIR).readHistory("u1");
      assert.equal(history.filter((m) => m.role === "user").length, 1);
      // M8：剔除后台通知消息后再数 turn 行为。
      assert.equal(history.filter((m) => m.role === "assistant" && !isBatchNotifyMessage(m)).length, 2);

      // O2：后台终态（上限 20min）
      const batches = await new TaskBatchService(TEST_DIR).listBatches("u1");
      assert.equal(batches.length, 1);
      const t1 = Date.now();
      let summary = await queryBatchJob("u1", TEST_DIR, batches[0]);
      let polls = 0;
      for (let i = 0; i < 120 && summary.status !== "completed" && summary.status !== "failed"; i++) {
        await new Promise((r) => setTimeout(r, 10000));
        polls++;
        summary = await queryBatchJob("u1", TEST_DIR, batches[0]);
      }
      const bgMs = Date.now() - t1;
      console.log(`V1 batch: ${summary.status} total=${summary.total} ok=${summary.completed} fail=${summary.failed} turnMs=${turnMs} bgMs=${bgMs} polls=${polls}`);
      assert.equal(summary.status, "completed");
      // F1 教训：落盘终态先于 control 注销，不等尾巴（orchestrator_end + finally）就断言+清理，
      // cleanup 会删目录而尾巴撞空文件翻 failed（V3b 同款窗口，照抄其等注销）。
      for (let i = 0; i < 300 && getBatchControl(batches[0]) !== null; i++) {
        await new Promise((r) => setTimeout(r, 1000));
      }
      assert.equal(getBatchControl(batches[0]), null, "后台 run 应已注销 control（不断言直接清必复现 F1）");
      assert.equal(summary.failed, 0);
      assert.equal(summary.completed, summary.total, "终态任务应全 completed");

      // O8：root 终态化 + 任务清单留证（Loop 逐轮对比 planner 行为稳定性）
      const batch = await new TaskBatchService(TEST_DIR).readBatch("u1", batches[0]);
      assert.equal(batch.tasks[batch.rootTaskId].status, "completed", "root 应随 batch 终态化");
      console.log("V1 tasks:", Object.values(batch.tasks)
        .map((t) => `${t.id}[${t.type}:${t.status} attempt=${t.attempt} node=${t.spec.inputs.nodeId ?? "-"}]`)
        .join(" | "));

      // O3+O9：任务节点全落袋；planner 可建合法父任务（如 science 学科），计数不卡死，
      // 6 主题覆盖由关键词断言证明；不许孤儿/影子节点，不许保留字 id。
      const mapAfter = await new MapService(TEST_DIR).readFullMap("u1");
      const newIds = Object.keys(mapAfter.nodes).filter((id) => !idsBefore.has(id));
      assert.ok(!newIds.includes("root"), "保留字 root 不得成为节点 id");
      const taskNodeIds = Object.values(batch.tasks)
        .filter((t) => t.id !== batch.rootTaskId)
        .map((t) => t.spec.inputs.nodeId as string);
      for (const t of Object.values(batch.tasks)) {
        if (t.id === batch.rootTaskId) continue;
        assert.equal(t.status, "completed", `${t.id} 应 completed`);
        assert.ok(t.spec.inputs.nodeId, `${t.id} 应有 nodeId`);
      }
      const allowed = new Set<string>(taskNodeIds);
      for (const id of taskNodeIds) {
        const parent = (mapAfter.nodes[id] as { parent?: string } | undefined)?.parent;
        if (parent && !idsBefore.has(parent)) allowed.add(parent);
      }
      const orphans = newIds.filter((id) => !allowed.has(id));
      assert.deepEqual(orphans, [], `不许有任务外影子节点，实际多出: ${orphans.join(",")}`);
      for (const id of taskNodeIds) {
        assert.ok(idsBefore.has(id) === false, `${id} 应为新建`);
        assert.match(id, NODE_ID_RE, `nodeId 非法: ${id}`);
        // 空交付检测：任务 completed 但节点目录不存在 = 整页静默丢失（V1 run3 实证）
        assert.ok(await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", id)),
          `空交付：任务完成但节点 ${id} 未落袋`);
        const nodeJson = await fse.readJson(path.join(TEST_DIR, "u1", "nodes", id, "node.json"));
        assert.ok((nodeJson.html_files?.length ?? 0) > 0, `${id} 应有 html`);
        for (const f of nodeJson.html_files as string[]) {
          const st = await fse.stat(path.join(TEST_DIR, "u1", "nodes", id, f));
          assert.ok(st.size > 100, `${id}/${f} 非空`);
        }
      }

      // O3 抽查：6 主题关键词至少出现在一个落袋 html 中（标题相符）
      const topics = ["光合作用", "呼吸作用", "蒸腾作用", "细胞分裂", "遗传变异", "生态系统"];
      const htmlTexts: string[] = [];
      for (const id of taskNodeIds) {
        const nodeJson = await fse.readJson(path.join(TEST_DIR, "u1", "nodes", id, "node.json"));
        for (const f of nodeJson.html_files as string[]) {
          htmlTexts.push(await fse.readFile(path.join(TEST_DIR, "u1", "nodes", id, f), "utf-8"));
        }
      }
      for (const kw of topics) {
        assert.ok(htmlTexts.some((h) => h.includes(kw)), `主题 ${kw} 应出现在某页中`);
      }

      // O5：trace 可读（doneEvent0/O1 已取，此处复用）
      assert.equal(doneEvent0.trace_id, batch.traceId, "done trace 与 batch.traceId 串联");
      const trace = await readTraceLog(TEST_DIR, "u1", batch.traceId);
      const traceEvents = trace.map((e) => e.event);
      assert.ok(traceEvents.includes("skill_continue"), "trace 应有 skill_continue");
      assert.ok(traceEvents.includes("done"), "trace 应有 done");
      passed = true;
    } finally {
      // 失败现场保留（TEST_DIR 不删），供 Loop 取证；通过才清理
      if (passed) await removeDirWithRetry(TEST_DIR);
      else console.log(`V1 现场保留: ${TEST_DIR}`);
    }
  });
});
