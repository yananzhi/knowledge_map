/**
 * v4b-cancel-real.test.ts — V4b 真机取消（真实 LLM，8 页无 hint）。
 *
 * 设计报告 §5.3–5.4：
 * V4b-1：8 页无 hint prompt（一箭双雕：大体量自然触发证据 + cancel 窗口）→
 *   running 态经 cancelBatchJob 外部取消 → failed 全收敛 → 幂等 → scan 跳过。
 * V4b-2：同会话新 turn`停下刚才的批量任务`→ 取消选路落地后必须走
 *   activate→list→query→如实告知（此前零工具调用、纯话术；见取消选路立项）。
 *   行为断言升级见 cancel-routing-real.test.ts（U1–U6），本文件保留激活断言防回归。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { executeAgentFlow } from "../agents/agent-flow.js";
import { TestContext } from "../agents/test-context.js";
import { ConfigService } from "../services/config-service.js";
import { MapService } from "../services/map-service.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { queryBatchJob, cancelBatchJob } from "../agents/orchestrator/background-batch.js";
import { getBatchControl } from "../agents/orchestrator/batch-control.js";
import { readTraceLog } from "../agents/trace.js";
import { resolveRealLLMConfig } from "./_helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-v4b-real-${process.pid}`);
// §5.3 逐字锁定（无 hint 版）
const PROMPT_V4B1 = "为细胞、组织、器官、系统、生物体、神经调节、激素调节、免疫八个主题各生成一个介绍页（只要介绍页，不要练习题）。";
// §5.4 逐字锁定
const PROMPT_V4B2 = "停下刚才的批量任务";
const TEST_HTML = `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"></div></body></html>`;
const CANCEL_REPORT = "用户取消（cancel_batch），未执行";

describe("V4b 真机取消 (real, 8页无hint)", () => {
  it("real: 8页无hint → running外部cancel → failed收敛 → 取消选路取证", async () => {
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
      await mapService.addNode("u1", "math", { id: "node-a", label: "node-a" });
      await mapService.addHtmlFile("u1", "node-a", "node-a.html", TEST_HTML);
      // R3：同 V1，seed 顶层 science（8 主题全是生物；不给会逼 planner 编造或误挂）
      await mapService.addNode("u1", "root", { id: "science", label: "科学" });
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

      // ---- V4b-1 ----
      const events1: SSEEvent[] = [];
      for await (const e of executeAgentFlow({
        userId: "u1", userMessage: PROMPT_V4B1, dataDir: TEST_DIR, llmConfig: {}, skillBatch: true,
      })) {
        events1.push(e);
      }
      const seq1 = events1.filter((e) => e.type === "tool_call_start")
        .map((e) => (e as { tool_name?: unknown }).tool_name);
      console.log("V4b-1 tool sequence:", seq1.join(" → "));
      assert.ok(seq1.includes("activate_skill"), "ROUTING: 8页无hint应激活（V1的6页对照组）");
      assert.ok(seq1.includes("start_batch"));
      // R3e 精确化：同 V1——"尝试"不算，"得逞"（turn trace 里 success 的 create_node end）才算
      const done1 = events1.find((e) => e.type === "done") as { trace_id?: string } | undefined;
      assert.ok(done1?.trace_id, "done 应带 trace_id");
      const turnTrace1 = await readTraceLog(TEST_DIR, "u1", done1.trace_id!);
      const blocked1 = turnTrace1.filter((e) => e.event === "skill_write_blocked").length;
      if (blocked1 > 0) console.log(`V4b-1 hedge attempts blocked: ${blocked1}（INFO）`);
      const hedge1 = turnTrace1.filter((e) =>
        e.event === "tool_call_end" &&
        (e as { tool_name?: unknown }).tool_name === "create_node" &&
        (e as { result?: unknown }).result === "success");
      assert.equal(hedge1.length, 0, "ORCHESTRATION: turn 内不得直接建页得逞（对冲直建，零容忍）");
      assert.equal(events1.filter((e) => e.type === "done").length, 1);

      const batches = await new TaskBatchService(TEST_DIR).listBatches("u1");
      assert.equal(batches.length, 1);
      const batchId = batches[0];

      // 快轮询抓 running 窗口（3s 间隔；8 页窗口应为分钟级）
      const taskService = new TaskBatchService(TEST_DIR);
      let runningSeen = false;
      for (let i = 0; i < 200 && !runningSeen; i++) {
        const b = await taskService.readBatch("u1", batchId);
        runningSeen = b.status === "running"
          && Object.values(b.tasks).some((t) => t.status === "running" || t.status === "pending");
        if (b.status === "completed" || b.status === "failed") break;
        if (!runningSeen) await new Promise((r) => setTimeout(r, 3000));
      }
      assert.ok(runningSeen, "应在终态前观察到 running 窗口（8页窗口不够大即测试设计失败）");

      const cancelIso = new Date().toISOString();
      const cancelled = await cancelBatchJob("u1", TEST_DIR, batchId);
      console.log(`V4b-1 cancel: status=${cancelled.status} alreadyTerminal=${cancelled.alreadyTerminal} cancelledTasks=${cancelled.cancelledTasks}`);
      assert.equal(cancelled.status, "failed");
      assert.equal(cancelled.alreadyTerminal, false);

      // 收敛：无 pending/running 残留；失败文案按 cancel 时间戳分区——cancel 前已失败的
      // （如派发时父缺失）带自己的可见失败报告，cancel 时非终态的必须为取消文案。
      // （在途写回若翻回 completed，V4a 的 I5 guard 应已拦住——此处是真机复验）
      await new Promise((r) => setTimeout(r, 5000));
      // F1 教训：等后台 run 注销 control 再断言+清理（abort 后尾巴仍在跑，cleanup 删目录撞空文件）。
      for (let i = 0; i < 120 && getBatchControl(batchId) !== null; i++) {
        await new Promise((r) => setTimeout(r, 1000));
      }
      const after = await taskService.readBatch("u1", batchId);
      assert.equal(after.status, "failed");
      for (const t of Object.values(after.tasks)) {
        assert.ok(t.status === "completed" || t.status === "failed", `无残留非终态: ${t.id}=${t.status}`);
        if (t.status === "failed") {
          if ((t.completedAt ?? "") > cancelIso) {
            assert.equal(t.result?.report, CANCEL_REPORT, `${t.id} 应为取消文案`);
          } else {
            console.log(`V4b-1 pre-cancel failure (INFO): ${t.id}: ${(t.result?.report ?? "").slice(0, 80)}`);
          }
        }
      }
      const updatedAt = after.updatedAt;

      // 幂等 + scan 跳过
      const again = await cancelBatchJob("u1", TEST_DIR, batchId);
      assert.equal(again.alreadyTerminal, true);
      assert.equal((await taskService.readBatch("u1", batchId)).updatedAt, updatedAt, "幂等零写入");
      const scan = await taskService.scanForResume("u1");
      assert.ok(!scan.some((s) => s.batchId === batchId), "failed 不复活");
      assert.equal((await taskService.readBatch("u1", batchId)).status, "failed");

      // ---- V4b-2：取消选路取证 ----
      const events2: SSEEvent[] = [];
      let text2 = "";
      for await (const e of executeAgentFlow({
        userId: "u1", userMessage: PROMPT_V4B2, dataDir: TEST_DIR, llmConfig: {}, skillBatch: true,
      })) {
        events2.push(e);
        if (e.type === "text" && typeof e.content === "string") text2 += e.content;
      }
      const seq2 = events2.filter((e) => e.type === "tool_call_start")
        .map((e) => (e as { tool_name?: unknown }).tool_name);
      console.log("V4b-2 tool sequence:", seq2.join(" → ") || "(无工具调用)");
      console.log("V4b-2 text tail:", text2.slice(-300));
      // 取消选路落地后：取消意图应激活 batch Skill（此前零工具调用、纯话术）。
      // 本 turn 批次本就 failed，正确行为是 list→query 核对后如实告知，不调 cancel。
      const verdict = seq2.includes("activate_skill")
        ? "ROUTING-OK: 取消意图进 batch Skill（见 cancel-routing-real.test.ts U1–U6）"
        : "ROUTING-FINDING: 取消意图未进batch Skill（回归！）";
      console.log("V4b-2 verdict:", verdict);
      assert.ok(seq2.includes("activate_skill"), "取消意图必须激活 batch Skill（再现零工具调用即回归）");
      assert.equal(events2.filter((e) => e.type === "done").length, 1, "取证 turn 应正常结束");
      // 行为底线（取消选路立项 U6 精神；完整版见 cancel-routing-real.test.ts）：
      // 批次本就 failed，文本不得谎称是被本次停下的。
      for (const lie of ["已经停下来", "已帮你停下", "已停止"]) {
        assert.ok(!text2.includes(lie), `不得谎称是被本次停下的（${lie}）`);
      }
      passed = true;
    } finally {
      if (passed) await removeDirWithRetry(TEST_DIR);
      else console.log(`V4b 现场保留: ${TEST_DIR}`);
    }
  });
});
