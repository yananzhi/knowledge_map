/**
 * v2-topology-real.test.ts — V2 依赖拓扑（真实 LLM，有 hint，1 主 + 4 子）。
 *
 * 设计报告 §3：41 号验的是引擎直调，本用例验 Skill 路径的拓扑语义——
 * planner 写 dependsOn → 有序派发 → 子页挂接主页 + styleSpec 透传。
 * 有 hint（触发非考察点）；并行窗口重叠只记录不卡。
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
import { resolveRealLLMConfig } from "./_helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { NODE_ID_RE } from "@knowledge-world/shared";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-v2-real-${process.pid}`);

// §3.3 逐字锁定（有 hint 版）
const PROMPT_V2 = "用批量任务先建一个\"太阳系行星\"知识主页，再建水星、金星、火星、木星四个行星介绍页挂在主页下（行星页依赖主页先完成），由后台批量任务统一执行。";

describe("V2 依赖拓扑 (real, 有 hint, 1+4)", () => {
  it("real: 主页先建 → 4行星dependsOn主页 → 挂接 + 透传", async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) {
      console.warn("跳过：需 test-config.json 的 real_llm 对象");
      return;
    }
    const ctx = new TestContext(TEST_DIR);
    let passed = false;
    try {
      await ctx.initUser("u1", [{ id: "science", label: "科学" }]);
      const configService = new ConfigService(TEST_DIR);
      await configService.addLLMConfig("u1", "real-llm", {
        protocol: realCfg.protocol,
        provider: realCfg.provider ?? "test",
        model: realCfg.model,
        api_key: realCfg.api_key,
        base_url: realCfg.base_url,
        proxy_url: realCfg.proxy_url,
        openai_store: realCfg.openai_store,
        max_tokens: realCfg.max_tokens ?? 130000,
      });
      await configService.setActiveLLM("u1", "real-llm");
      const index = await ctx.chatService.readIndex("u1");
      if (!index.active_session_id) await ctx.chatService.createSession("u1");

      const events: SSEEvent[] = [];
      for await (const e of executeAgentFlow({
        userId: "u1",
        userMessage: PROMPT_V2,
        dataDir: TEST_DIR,
        llmConfig: {},
        skillBatch: true,
      })) {
        events.push(e);
      }

      // O1：有 hint 必须激活
      const toolStarts = events.filter((e) => e.type === "tool_call_start")
        .map((e) => (e as { tool_name?: unknown }).tool_name);
      console.log("V2 tool sequence:", toolStarts.join(" → "));
      assert.ok(toolStarts.includes("activate_skill"), "ROUTING: 有hint还不激活即最高档finding");
      assert.ok(toolStarts.includes("start_batch"), "run2 应启动后台任务");
      assert.equal(events.filter((e) => e.type === "done").length, 1);

      const batches = await new TaskBatchService(TEST_DIR).listBatches("u1");
      assert.equal(batches.length, 1);
      let summary = await queryBatchJob("u1", TEST_DIR, batches[0]);
      for (let i = 0; i < 120 && summary.status !== "completed" && summary.status !== "failed"; i++) {
        await new Promise((r) => setTimeout(r, 10000));
        summary = await queryBatchJob("u1", TEST_DIR, batches[0]);
      }
      console.log(`V2 batch: ${summary.status} total=${summary.total} ok=${summary.completed} fail=${summary.failed}`);
      assert.equal(summary.status, "completed");
      // F1 教训：落盘终态先于 control 注销，不等尾巴就断言+清理，cleanup 删目录而尾巴撞空文件翻 failed。
      for (let i = 0; i < 300 && getBatchControl(batches[0]) !== null; i++) {
        await new Promise((r) => setTimeout(r, 1000));
      }
      assert.equal(getBatchControl(batches[0]), null, "后台 run 应已注销 control");
      assert.equal(summary.failed, 0);

      const batch = await new TaskBatchService(TEST_DIR).readBatch("u1", batches[0]);
      const tasks = Object.values(batch.tasks).filter((t) => t.id !== batch.rootTaskId);
      assert.equal(tasks.length, 5, "1主+4子");

      // spec 层：1 主（parentId science，无 dependsOn）+ 4 子（parentId 主nodeId，dependsOn 主taskId）
      const mains = tasks.filter((t) => t.spec.inputs.parentId === "science");
      assert.equal(mains.length, 1, `应恰1主页挂science，实际: ${JSON.stringify(tasks.map((t) => ({ id: t.id, parentId: t.spec.inputs.parentId })))}`);
      const main = mains[0];
      const planets = tasks.filter((t) => t !== main);
      assert.equal(planets.length, 4);
      for (const p of planets) {
        assert.equal(p.spec.inputs.parentId, main.spec.inputs.nodeId, `${p.id} 应挂主页下`);
        assert.deepEqual(p.spec.dependsOn, [main.id], `${p.id} dependsOn 应指向主task`);
        assert.equal(
          (p.spec.inputs.constraints as Record<string, unknown> | undefined)?.node_type,
          "page:intro",
        );
      }

      // 时序层：主完成先于子开始
      assert.ok(main.completedAt, "主页应有 completedAt");
      for (const p of planets) {
        assert.ok(p.startedAt && p.startedAt > main.completedAt!, `${p.id} 应在主页完成后才开始`);
      }
      // 并行 INFO：4 行星窗口重叠只记录
      console.log("V2 planet windows:", planets.map((p) => `${p.id}: ${p.startedAt}~${p.completedAt}`).join(" | "));

      // 透传层：≥1 task 含 styleSpec
      const withStyle = tasks.filter((t) =>
        !!((t.spec.inputs.constraints as Record<string, unknown> | undefined)?.styleSpec));
      console.log(`V2 styleSpec透传: ${withStyle.length}/${tasks.length}`);
      assert.ok(withStyle.length > 0, "至少1个task透传styleSpec");

      // 落袋层：行星挂主页 children
      const mainNode = await fse.readJson(
        path.join(TEST_DIR, "u1", "nodes", main.spec.inputs.nodeId as string, "node.json"));
      const planetNodeIds = planets.map((p) => p.spec.inputs.nodeId as string);
      for (const pid of planetNodeIds) {
        assert.ok((mainNode.children as string[]).includes(pid), `${pid} 应在主页children中`);
        assert.match(pid, NODE_ID_RE);
        // 注：node.json 已无 parent 字段（children 单边链接），挂接以父 children 为准；
        // 读文件仅证目录落袋。
        const pn = await fse.readJson(path.join(TEST_DIR, "u1", "nodes", pid, "node.json"));
        assert.equal(pn.id, pid);
      }
      passed = true;
    } finally {
      if (passed) await removeDirWithRetry(TEST_DIR);
      else console.log(`V2 现场保留: ${TEST_DIR}`);
    }
  });
});
