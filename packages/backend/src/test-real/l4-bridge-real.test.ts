/**
 * l4-bridge-real.test.ts — L4 Bridge 真机黄金链（真实 LLM，C5 出口）。
 *
 * mini 计划"学勾股定理"（1 concept intro+exercise = 2 页）→ freeze 建单 →
 * confirm 经生产 runner 真跑（concurrency 2，含 followup 回填 + setPrebuild）→
 * poll completed → 回填对照 + 落袋 + plan.prebuild completed。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { TestContext } from "../agents/test-context.js";
import { MapService } from "../services/map-service.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import {
  createBuildDecision,
  listPendingDecisions,
  confirmBuildDecision,
} from "../agents/learning-to-batch.js";
import { runPrebuildBatchInBackground } from "../agents/prebuild-runner.js";
import { queryBatchJob } from "../agents/orchestrator/background-batch.js";
import { getBatchControl } from "../agents/orchestrator/batch-control.js";
import { resolveRealLLMConfig } from "./_helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { NODE_ID_RE } from "@knowledge-world/shared";
import type { LLMConfig } from "../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-l4-real-${process.pid}`);

const SLUGS: Record<string, string> = { "勾股定理": "pythagorean" };

describe("L4 Bridge 真机黄金链 (real)", () => {
  it("real: freeze→confirm→真跑completed→回填+挂载", async () => {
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
      max_tokens: 16384,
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
            id: "c1", parent_id: null, concept: "勾股定理",
            mastery: "unknown", is_prerequisite: false, depends_on: [],
            status: "pending", tasks: [
              { task_type: "intro", target_concept: "勾股定理", status: "pending" },
              { task_type: "exercise", target_concept: "勾股定理", status: "pending" },
            ],
          },
        ],
        applications: [],
        extensions: [],
        status: "active",
        reuse: false,
      });

      const decision = await createBuildDecision(TEST_DIR, "u1", plans, plan.id, "full", SLUGS);
      assert.equal(decision.status, "WAITING_FOR_USER");
      assert.equal((await listPendingDecisions(TEST_DIR, "u1")).length, 1);

      const out = await confirmBuildDecision(
        {
          dataDir: TEST_DIR, userId: "u1", plans, mapService, taskService,
          sessionId: "sess-l4",
          runner: ({ batchId, userRequest }) => {
            runPrebuildBatchInBackground({
              userId: "u1", dataDir: TEST_DIR, sessionId: "sess-l4",
              batchId, userRequest, planId: plan.id, scope: "full",
              llmConfig: backendLlm as never,
            });
          },
        },
        decision.id,
      );
      console.log(`L4 bridge: batch=${out.batch_id} tasks=${out.task_count}`);
      assert.equal(out.task_count, 2);
      assert.equal((await listPendingDecisions(TEST_DIR, "u1")).length, 0);

      let summary = await queryBatchJob("u1", TEST_DIR, out.batch_id);
      for (let i = 0; i < 120 && summary.status !== "completed" && summary.status !== "failed"; i++) {
        await new Promise((r) => setTimeout(r, 10000));
        summary = await queryBatchJob("u1", TEST_DIR, out.batch_id);
      }
      console.log(`L4 batch: ${summary.status} ok=${summary.completed} fail=${summary.failed}`);
      assert.equal(summary.status, "completed");
      // F1 教训：等 control 注销再断言+清理（终态落盘先于尾巴，cleanup 删目录撞空文件翻 failed）。
      for (let i = 0; i < 300 && getBatchControl(out.batch_id) !== null; i++) {
        await new Promise((r) => setTimeout(r, 1000));
      }
      assert.equal(summary.failed, 0);

      // 回填对照（runner followup 已跑；回填是 fire-and-forget，轮询槽位收敛再断言）
      let done = await plans.getPlan("u1", plan.id);
      for (let i = 0; i < 60 && (done?.concepts[0].tasks[0].node_id === undefined || done?.concepts[0].tasks[1].node_id === undefined); i++) {
        await new Promise((r) => setTimeout(r, 1000));
        done = await plans.getPlan("u1", plan.id);
      }
      assert.equal(done?.concepts[0].tasks[0].node_id, "pythagorean-intro");
      assert.equal(done?.concepts[0].tasks[1].node_id, "pythagorean-exercise");
      assert.equal(done?.prebuild?.status, "completed");
      assert.equal(done?.prebuild?.batch_id, out.batch_id);

      // 落袋 + nodeId 合法
      const batch = await taskService.readBatch("u1", out.batch_id);
      for (const t of Object.values(batch.tasks)) {
        if (t.id === batch.rootTaskId) continue;
        const nid = t.spec.inputs.nodeId as string;
        assert.match(nid, NODE_ID_RE, `nodeId 非法: ${nid}`);
        const nodeJson = await fse.readJson(path.join(TEST_DIR, "u1", "nodes", nid, "node.json"));
        assert.ok((nodeJson.html_files?.length ?? 0) > 0, `${nid} 应有 html 落袋`);
      }
      passed = true;
    } finally {
      if (passed) await removeDirWithRetry(TEST_DIR);
      else console.log(`L4 现场保留: ${TEST_DIR}`);
    }
  }, { timeout: 1500000 });
});
