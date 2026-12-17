/**
 * 42-skill-batch-flow-real.test.ts — Skill 长程双 run 真实 LLM 端到端验收（B3b D7）。
 *
 * 直接调 executeAgentFlow（skillBatch: true），不断言固定 tool 序列（真实 LLM 自由发挥），
 * 只断言 Skill 链路形状：run1 激活 batch → run2 调 start_batch → 后台终态 → 双 assistant 消息 → 单 done。
 * 请求批量生成 3 个介绍页（page-gen 真建页，成本对标 41 号用例）；只读探索不用 batch（manifest 语义）。
 * 无 LLM 配置时 resolveRealLLMConfig 抛错，不静默跳过。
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
import { resolveRealLLMConfig, isBatchNotifyMessage } from "./_helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-b3b-real-${process.pid}`);

const TEST_HTML = `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"><canvas id="c"></canvas></div></body></html>`;

async function setupNode(userId: string, nodeId: string): Promise<void> {
  // 必须经 MapService 建节点（map.json 入树 + node.json + html），直接写文件会让 get_node 报不存在。
  const mapService = new MapService(TEST_DIR);
  await mapService.addNode(userId, "math", { id: nodeId, label: nodeId });
  await mapService.addHtmlFile(userId, nodeId, `${nodeId}.html`, TEST_HTML);
}

describe("42-skill-batch-flow (real)", () => {
  it("real: 双 run Skill 链路（激活→start→后台终态→双消息→单 done）", async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) {
      console.warn("跳过：real_llm 配置为 env_default，需 test-config.json 的 real_llm 对象");
      return;
    }
    const ctx = new TestContext(TEST_DIR);
    try {
      await ctx.initUser("u1", [{ id: "math", label: "数学" }]);
      await setupNode("u1", "node-a");
      await setupNode("u1", "node-b");
      await setupNode("u1", "node-c");
      // 磁盘 LLM 切真配置（flow 从 config.json 读 key）。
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

      const events: SSEEvent[] = [];
      let lastText = "";
      for await (const e of executeAgentFlow({
        userId: "u1",
        userMessage: "用批量任务为勾股定理、直角三角形、平方根三个主题各生成一个介绍页（只要介绍页，不要练习题），由后台批量任务统一执行。",
        dataDir: TEST_DIR,
        llmConfig: {},
        skillBatch: true,
      })) {
        events.push(e);
        if (e.type === "text" && typeof e.content === "string") lastText += e.content;
      }
      console.log("assistant text tail:", lastText.slice(-300));

      const toolStarts = events.filter((e) => e.type === "tool_call_start")
        .map((e) => (e as { tool_name?: unknown }).tool_name);
      console.log("tool sequence:", toolStarts.join(" → "));
      assert.ok(toolStarts.includes("activate_skill"), "run1 应激活 Skill");
      assert.ok(toolStarts.includes("start_batch"), "run2 应启动后台任务");
      assert.equal(events.filter((e) => e.type === "done").length, 1, "全局单 done");

      const history = await new ChatService(TEST_DIR).readHistory("u1");
      assert.equal(history.filter((m) => m.role === "user").length, 1);
      // M8：剔除后台通知消息（终态回推/里程碑）后再数 turn 行为。
      assert.equal(history.filter((m) => m.role === "assistant" && !isBatchNotifyMessage(m)).length, 2, "run1+run2 各一条");

      const batches = await new TaskBatchService(TEST_DIR).listBatches("u1");
      assert.equal(batches.length, 1);
      // 真建页慢（page-gen×N），poll 上限 15 分钟
      let summary = await queryBatchJob("u1", TEST_DIR, batches[0]);
      for (let i = 0; i < 90 && summary.status !== "completed" && summary.status !== "failed"; i++) {
        await new Promise((r) => setTimeout(r, 10000));
        summary = await queryBatchJob("u1", TEST_DIR, batches[0]);
      }
      console.log("batch status:", summary.status, JSON.stringify({
        total: summary.total, completed: summary.completed, failed: summary.failed,
      }));
      assert.equal(summary.status, "completed");
    } finally {
      await removeDirWithRetry(TEST_DIR);
    }
  });
});
