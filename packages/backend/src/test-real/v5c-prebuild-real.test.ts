/**
 * v5c-prebuild-real.test.ts — V5c 真机 mini 链（真实 LLM，可选，token 已批准）。
 *
 * 设计报告 §6.4：mini 计划"学勾股定理"（3 concept + 1 application）→ 冻结快照 →
 * planToSpecsWithSlots(scope full) → startPrebuildBatch 真跑（concurrency 2）→
 * poll completed → 回填对照 → O3/O9。slugs 由测试显式供给（来源记录在断言旁）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { TestContext } from "../agents/test-context.js";
import { MapService } from "../services/map-service.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { startPrebuildBatch } from "../services/learning-prebuild-service.js";
import { runOrchestrator } from "../agents/orchestrator/orchestrator.js";
import { queryBatchJob } from "../agents/orchestrator/background-batch.js";
import { getBatchControl } from "../agents/orchestrator/batch-control.js";
import { readTraceLog } from "../agents/trace.js";
import { resolveRealLLMConfig } from "./_helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { NODE_ID_RE } from "@knowledge-world/shared";
import type { LLMConfig } from "../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-v5c-real-${process.pid}`);

// slugs 来源：测试显式供给（确定性；sanitize 回落路径已有单测覆盖）
const SLUGS: Record<string, string> = {
  "勾股定理": "pythagorean",
  "直角三角形": "right-triangle",
  "三角函数初步": "trig-basics",
  "测量旗杆高度": "flagpole",
};

function kinds(list: Array<"intro" | "exercise" | "quiz">, target: string) {
  return list.map((k) => ({ task_type: k, target_concept: target, status: "pending" as const }));
}

describe("V5c 真机mini链 (real)", () => {
  it("real: 冻结→prebuild→真跑completed→回填对照", async () => {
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
      const plans = new LearningPlanService(mapService);
      const taskService = new TaskBatchService(TEST_DIR);

      const plan = await plans.createPlan("u1", {
        goal: "学勾股定理",
        goal_concept: "勾股定理",
        overview: { purpose: "掌握勾股定理", status: "done" },
        prerequisites: [],
        concepts: [
          {
            id: "c1", parent_id: null, concept: "直角三角形",
            mastery: "unknown", is_prerequisite: false, depends_on: [],
            // 现行规则：预构建只建 intro + quiz，plan 里残留的 exercise 会被跳过不建页
            // （见 learning-prebuild-ladder.test.ts 顶部说明）。旧夹具写 exercise ⇒ 每条只产 1 个 spec，
            // 于是 task_count=4 与本用例「2+2+1+1==6」的意图不符（2026-10-15 定性：夹具过时，非产品 bug）。
            status: "pending", tasks: kinds(["intro", "quiz"], "直角三角形"),
          },
          {
            id: "c2", parent_id: null, concept: "勾股定理",
            mastery: "unknown", is_prerequisite: false, depends_on: ["c1"],
            status: "pending", tasks: kinds(["intro", "quiz"], "勾股定理"),
          },
          {
            id: "c3", parent_id: null, concept: "三角函数初步",
            mastery: "unknown", is_prerequisite: false, depends_on: ["c2"],
            status: "pending", tasks: kinds(["intro"], "三角函数初步"),
          },
        ],
        applications: [{ id: "a1", title: "测量旗杆高度", involves: ["勾股定理"], status: "pending" }],
        extensions: [],
        status: "active",
        reuse: false,
      });

      const started = await startPrebuildBatch(
        {
          dataDir: TEST_DIR, userId: "u1", plans, mapService, taskService,
          sessionId: "sess-v5c",
          runner: ({ batchId, userRequest }) => {
            void runOrchestrator({
              userId: "u1", dataDir: TEST_DIR, userRequest,
              parentSessionId: "sess-v5c", llmConfig: backendLlm,
              concurrency: 2,
              resumeFrom: { batchId },
            });
          },
        },
        { planId: plan.id, scope: "full", slugs: SLUGS },
      );
      console.log(`V5c prebuild: batch=${started.batch_id} tasks=${started.task_count} parent=${started.parent_node_id}`);
      assert.equal(started.task_count, 6, "2+2+1+1==6 spec");

      let summary = await queryBatchJob("u1", TEST_DIR, started.batch_id);
      for (let i = 0; i < 120 && summary.status !== "completed" && summary.status !== "failed"; i++) {
        await new Promise((r) => setTimeout(r, 10000));
        summary = await queryBatchJob("u1", TEST_DIR, started.batch_id);
      }
      console.log(`V5c batch: ${summary.status} ok=${summary.completed} fail=${summary.failed}`);
      assert.equal(summary.status, "completed");
      // F1 教训：等 control 注销再断言+清理（终态落盘先于尾巴，cleanup 删目录撞空文件翻 failed）。
      for (let i = 0; i < 300 && getBatchControl(started.batch_id) !== null; i++) {
        await new Promise((r) => setTimeout(r, 1000));
      }
      assert.equal(summary.failed, 0);

      // slots↔tasks 对照 + nodeId 合法 + 落袋
      const batch = await taskService.readBatch("u1", started.batch_id);
      for (const t of Object.values(batch.tasks)) {
        if (t.id === batch.rootTaskId) continue;
        const nid = t.spec.inputs.nodeId as string;
        assert.match(nid, NODE_ID_RE, `nodeId 非法: ${nid}`);
        const nodeJson = await fse.readJson(path.join(TEST_DIR, "u1", "nodes", nid, "node.json"));
        assert.ok((nodeJson.html_files?.length ?? 0) > 0, `${nid} 应有 html 落袋`);
      }
      const trace = await readTraceLog(TEST_DIR, "u1", batch.traceId);
      assert.ok(trace.some((e) => e.event === "prebuild_batch_created"));

      await plans.setPrebuild("u1", plan.id, { batch_id: started.batch_id, scope: "full", status: "completed" });
      const done = await plans.getPlan("u1", plan.id);
      assert.equal(done?.prebuild?.status, "completed");
      passed = true;
    } finally {
      if (passed) await removeDirWithRetry(TEST_DIR);
      else console.log(`V5c 现场保留: ${TEST_DIR}`);
    }
  });
});
