/**
 * v3b-rerun-real.test.ts — V3b 真机 rerun-after-terminal（真实 LLM）。
 *
 * 设计报告 §4.3：与 V1 解耦的自包含小批次（2 介绍页，有 hint 保触发），
 * 经真实 batch-control 路由 rerun → 断言 R1 现状（warning + running 悬空 + pending），
 * 再经 runOrchestrator({resumeFrom}) 真机重派至 completed（确认项④选 B，token 不设限）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Fastify from "fastify";
import { executeAgentFlow } from "../agents/agent-flow.js";
import { TestContext } from "../agents/test-context.js";
import { ConfigService } from "../services/config-service.js";
import { MapService } from "../services/map-service.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { queryBatchJob } from "../agents/orchestrator/background-batch.js";
import { runOrchestrator } from "../agents/orchestrator/orchestrator.js";
import { batchControlRoutes } from "../routes/batch-control-routes.js";
import { getBatchControl } from "../agents/orchestrator/batch-control.js";
import { resolveRealLLMConfig } from "./_helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";
import type { LLMConfig } from "../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-v3b-real-${process.pid}`);
const TOKEN = "test-v3b-rerun-token-xyz";
const PROMPT = "用批量任务为小数加法、小数减法两个主题各生成一个介绍页（只要介绍页，不要练习题），由后台批量任务统一执行。";
const TEST_HTML = `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"></div></body></html>`;

describe("V3b 真机rerun (real)", () => {
  it("real: 小批次completed → 路由rerun → 真机重派completed", async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) {
      console.warn("跳过：需 test-config.json 的 real_llm 对象");
      return;
    }
    const backendLlm: LLMConfig = {
      protocol: realCfg.protocol,
      provider: realCfg.provider ?? "test",
      model: realCfg.model,
      api_key: realCfg.api_key,
      base_url: realCfg.base_url,
      proxy_url: realCfg.proxy_url,
      max_tokens: realCfg.max_tokens ?? 130000,
      // 血泪：直调 runOrchestrator 必须带 openai_store:false，否则 SDK 发 item_reference，
      // 无状态中转必 400（84742af 旧案；agent-flow 路径经 config 自动带，直调需手写）。
      openai_store: false,
    };
    const ctx = new TestContext(TEST_DIR);
    let passed = false;
    try {
      await ctx.initUser("u1", [{ id: "math", label: "数学" }]);
      const mapService = new MapService(TEST_DIR);
      await mapService.addNode("u1", "math", { id: "node-a", label: "node-a" });
      await mapService.addHtmlFile("u1", "node-a", "node-a.html", TEST_HTML);
      const configService = new ConfigService(TEST_DIR);
      await configService.addLLMConfig("u1", "real-llm", { ...backendLlm, openai_store: realCfg.openai_store });
      await configService.setActiveLLM("u1", "real-llm");
      const index = await ctx.chatService.readIndex("u1");
      if (!index.active_session_id) await ctx.chatService.createSession("u1");

      const events: SSEEvent[] = [];
      for await (const e of executeAgentFlow({
        userId: "u1", userMessage: PROMPT, dataDir: TEST_DIR, llmConfig: {}, skillBatch: true,
      })) {
        events.push(e);
      }
      const toolStarts = events.filter((e) => e.type === "tool_call_start")
        .map((e) => (e as { tool_name?: unknown }).tool_name);
      console.log("V3b turn tool sequence:", toolStarts.join(" → "));
      assert.ok(toolStarts.includes("start_batch"));

      const batches = await new TaskBatchService(TEST_DIR).listBatches("u1");
      assert.equal(batches.length, 1);
      const batchId = batches[0];
      let summary = await queryBatchJob("u1", TEST_DIR, batchId);
      for (let i = 0; i < 120 && summary.status !== "completed" && summary.status !== "failed"; i++) {
        await new Promise((r) => setTimeout(r, 10000));
        summary = await queryBatchJob("u1", TEST_DIR, batchId);
      }
      assert.equal(summary.status, "completed");
      assert.equal(summary.failed, 0);

      // 挑第 1 个非 root completed task 做 rerun
      const taskService = new TaskBatchService(TEST_DIR);
      const before = await taskService.readBatch("u1", batchId);
      const target = Object.values(before.tasks).find((t) => t.id !== before.rootTaskId && t.status === "completed");
      assert.ok(target, "应有可重跑的 completed task");

      // 等后台 run 走到 finally 注销 control（落盘 completed 先于注销，有窗口期；
      // 不等就 rerun 会命中"批次仍在运行"分支，warning 断言抽风）
      for (let i = 0; i < 300 && getBatchControl(batchId) !== null; i++) {
        await new Promise((r) => setTimeout(r, 1000));
      }
      assert.equal(getBatchControl(batchId), null, "后台 run 应已注销 control");

      const app = Fastify();
      void app.register(batchControlRoutes, { token: TOKEN, dataDir: TEST_DIR });
      await app.ready();
      try {
        const res = await app.inject({
          method: "POST",
          url: `/api/debug/batch-control/u1/${batchId}/rerun/${target.id}?token=${TOKEN}`,
        });
        assert.equal(res.statusCode, 200);
        const body = res.json() as { rerun?: boolean; warning?: string };
        assert.equal(body.rerun, true);
        console.log("V3b rerun warning:", body.warning ?? "(无)");
        assert.ok(body.warning, "R1 现状：终态批次无运行中 Orchestrator，应带 warning");
      } finally {
        await app.close();
      }

      const afterRerun = await taskService.readBatch("u1", batchId);
      assert.equal(afterRerun.status, "running");
      assert.equal(afterRerun.tasks[target.id].status, "pending");
      assert.equal(afterRerun.tasks[target.id].attempt, target.attempt + 1);

      // 真机重派（review 走真 LLM）
      const result = await runOrchestrator({
        userId: "u1", dataDir: TEST_DIR, userRequest: "v3b 重跑",
        parentSessionId: "sess-v3b", llmConfig: backendLlm,
        resumeFrom: { batchId },
      });
      console.log("V3b resume result:", result.status);
      assert.equal(result.status, "completed");
      const final = await taskService.readBatch("u1", batchId);
      assert.equal(final.tasks[target.id].status, "completed");
      assert.equal(final.tasks[target.id].attempt, target.attempt + 1);
      passed = true;
    } finally {
      if (passed) await removeDirWithRetry(TEST_DIR);
      else console.log(`V3b 现场保留: ${TEST_DIR}`);
    }
  });
});
