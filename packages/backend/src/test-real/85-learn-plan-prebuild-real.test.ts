/**
 * 85-learn-plan-prebuild（端到端真实 LLM）：
 * 学习计划 × 长程任务融合——确认计划后全量预构建。
 *
 * 链路：聊天建计划（step1）→ 用户确认+选全量预构建（step2）
 *   → 起 Batch（一页一任务，诊断卷除外）→ 页建完回填 node_id
 *   → 失败不阻塞，失败清单自动追加聊天消息。
 *
 * 实现契约（实现侧必须满足，TDD 先行）：
 *   C1: plan 上记录预构建批次：plan.prebuild = { batch_id, scope: "full" | "first", status }
 *   C2: Batch 任务粒度一页一任务：每个 TaskNode.spec.inputs 含 nodeId + htmlFilename，
 *       页面类型经 constraints.node_type 透传（page:intro / page:quiz；exercise 任务跳过不建页）
 *   C3: 诊断卷（probe quiz）不进 Batch：task.description 不含 摸底/诊断/probe
 *   C4: 完成的任务必回填：plan 内对应条目 node_id == task.inputs.nodeId，且节点有 HTML
 *   C5: 失败任务不阻塞 Batch；Batch 完成后失败清单自动追加一条聊天消息（含失败页名）
 *   C6: 全量 completeness：plan concepts 里实际出现的任务类型（intro/exercise/quiz），
 *       Batch 里必须全覆盖；Batch 任务数 >= 计划任务总数
 *
 * 运行：
 *   npm run test:real:record -- 85  # 真调 + 录制聊天步骤（Batch 子 agent 调用每次真调，省着跑）
 *   npm run test:real               # 混合缓存
 *
 * 成本提示：直角三角形约 3 概念 × 3 任务 + 应用 ≈ 10 个 page-gen 子 agent，
 *   force-real 单次约 150-250k tokens。Batch 子 agent 调用不进 runCase 录制，
 *   每次运行都是真调——只在实现变更后重跑，平时跑 only-cached。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { runRealCase, getUserDir } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";

const POLL_INTERVAL_MS = 10_000;
const POLL_TIMEOUT_MS = 25 * 60 * 1000;

interface PrebuildRef {
  batch_id: string;
  scope: "full" | "first";
  status: string;
}

interface PlanDoc {
  plans?: Array<{
    id?: string;
    goal?: string;
    goal_concept?: string;
    status?: string;
    prebuild?: PrebuildRef;
    concepts?: Array<{
      id?: string;
      concept?: string;
      node_id?: string;
      tasks?: Array<{ task_type?: string; target_concept?: string; node_id?: string; status?: string }>;
    }>;
  }>;
}

interface TaskBatchDoc {
  batchId?: string;
  status?: string;
  tasks?: Record<
    string,
    {
      id?: string;
      type?: string;
      status?: string;
      spec?: {
        description?: string;
        inputs?: { nodeId?: string; parentId?: string; htmlFilename?: string; constraints?: { node_type?: string } };
        acceptanceCriteria?: string[];
      };
      result?: { status?: string; report?: string; artifacts?: { updatedNodeIds?: string[] } };
    }
  >;
}

async function waitBatchDone(tasksDir: string, batchId: string): Promise<TaskBatchDoc> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  for (;;) {
    try {
      const doc = (await fse.readJson(path.join(tasksDir, `${batchId}.json`))) as TaskBatchDoc;
      if (doc.status === "completed" || doc.status === "failed") return doc;
    } catch { /* 未落盘就继续等 */ }
    assert.ok(Date.now() < deadline, `Batch ${batchId} 在 25 分钟内未跑完`);
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

describe("85-learn-plan-prebuild (real, e2e)", () => {
  it("real: 确认计划后全量预构建并回填", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    // C6-85 纪律：plan/batch id 系服务端生成、每次运行都不同，录制回放必把旧 id
    // 当 canned tool-call 重放（plan not found 假红）。本用例只许 force-real，
    // 永不写录制（mixed/only-cached 下跳过，不写 poisoned recording）。
    if (realMode !== "force-real") {
      t.skip(`85 要求 force-real（server-generated id 不可回放），当前 ${realMode}`);
      return;
    }
    let result;
    try {
      result = await runRealCase("85-learn-plan-prebuild", { realMode });
    } catch (err) {
      if (err instanceof SkipCaseError) {
        t.skip(err.message);
        return;
      }
      throw err;
    }
    const userDir = getUserDir(result);

    // ---- A1: 计划已建且挂了预构建批次（C1）----
    const planDoc = (await fse.readJson(path.join(userDir, "learning-plan.json"))) as PlanDoc;
    assert.ok((planDoc.plans ?? []).length >= 1, "应有至少一个学习计划");
    const plan = planDoc.plans![0];
    assert.ok((plan.goal_concept ?? "").includes("直角三角形"), `goal_concept 应与直角三角形相关，实际：${plan.goal_concept}`);
    assert.ok(plan.prebuild?.batch_id, `计划应记录 prebuild.batch_id，实际：${JSON.stringify(plan.prebuild)}`);
    assert.equal(plan.prebuild!.scope, "full", "用户选的是全量预构建");

    // ---- A2: Batch 任务一页一任务、诊断卷除外（C2/C3）----
    const batch = await waitBatchDone(path.join(userDir, "tasks"), plan.prebuild!.batch_id);
    const tasks = Object.values(batch.tasks ?? {}).filter((x) => x.id !== "root");
    assert.ok(tasks.length >= 2, `Batch 至少应有 2 个页面任务，实际 ${tasks.length}`);
    for (const task of tasks) {
      assert.equal(task.type, "page-gen", `任务 ${task.id} 应为 page-gen 类型`);
      assert.ok(task.spec?.inputs?.nodeId, `任务 ${task.id} 应有一页一 nodeId`);
      assert.ok(task.spec?.inputs?.htmlFilename, `任务 ${task.id} 应有一页一 htmlFilename`);
      assert.ok(
        !/摸底|诊断|probe/i.test(task.spec?.description ?? ""),
        `诊断卷不应进 Batch，任务 ${task.id} 描述含诊断字样：${task.spec?.description}`,
      );
    }

    // ---- A2b: 全量 completeness——计划里有的任务类型，Batch 里一个不能少（C6）----
    // 相对断言（不硬编码题量）：plan 实际含哪些 task_type，Batch 就必须覆盖哪些，
    // 且 Batch 任务数 >= 计划任务总数（全量，不是只建第一页）。
    const planFlavors = new Set(
      (plan.concepts ?? []).flatMap((c) => (c.tasks ?? []).map((x) => x.task_type ?? "")),
    );
    const batchFlavors = new Set(
      tasks.map((x) => x.spec?.inputs?.constraints?.node_type ?? ""),
    );
    const flavorOf = (taskType: string): string => (taskType === "quiz" ? "page:quiz" : "page:intro");
    for (const flavor of planFlavors) {
      // exercise/review 任务按 2026-10-05 决策不建页，不应要求 batch 覆盖。
      if (!flavor || flavor === "exercise" || flavor === "review") continue;
      const expected = flavorOf(flavor);
      const hit =
        batchFlavors.has(expected) ||
        tasks.some((x) => new RegExp(flavor, "i").test(x.spec?.description ?? ""));
      assert.ok(
        hit,
        `计划含 ${flavor} 任务，Batch 里应有对应页面任务（node_type=${expected} 或描述含该类型）。Batch 类型实际：[${[...batchFlavors].join(",")}]`,
      );
    }
    const planTaskCount = (plan.concepts ?? []).reduce((n, c) => n + (c.tasks ?? []).length, 0);
    assert.ok(
      tasks.length >= planTaskCount,
      `全量预构建：Batch 任务数(${tasks.length}) 应 >= 计划任务总数(${planTaskCount})，只建第一页不算过关`,
    );
    console.log(`\n[85-learn-plan-prebuild] plan flavors: [${[...planFlavors].join(",")}] -> batch node_types: [${[...batchFlavors].join(",")}]`);

    // ---- A3: 完成的任务必回填 node_id 且节点有 HTML（C4）----
    const completed = tasks.filter((x) => x.status === "completed");
    assert.ok(completed.length >= 1, `至少 1 个任务完成，实际完成 ${completed.length}/${tasks.length}`);
    // 回填是 fire-and-forget（onProgress void，不在 control 内）：batch 落终态时
    // 最后几个槽位可能还在排队写 plan 文件；子 agent 的 html 落盘也可能晚于 batch 终态
    // 标记。轮询收敛再断言（L4 同款；85 连跪根因）。
    const needIds = completed.map((x) => x.spec!.inputs!.nodeId!);
    const backfillDeadline = Date.now() + 120_000;
    let planText = "";
    const missingNow = (): string[] => {
      const missing: string[] = [];
      for (const id of needIds) {
        if (!planText.includes(`"node_id":"${id}"`)) {
          missing.push(`${id}(回填)`);
          continue;
        }
        try {
          const files = fse.readdirSync(path.join(userDir, "nodes", id));
          if (!files.some((f) => f.endsWith(".html"))) missing.push(`${id}(html)`);
        } catch {
          missing.push(`${id}(目录)`);
        }
      }
      return missing;
    };
    for (;;) {
      const planDocNow = (await fse.readJson(path.join(userDir, "learning-plan.json"))) as PlanDoc;
      planText = JSON.stringify(planDocNow);
      const missing = missingNow();
      if (missing.length === 0) break;
      assert.ok(Date.now() < backfillDeadline, `回填/html 120s 未收敛，缺：${missing.join(",")}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
    for (const task of completed) {
      const nodeId = task.spec!.inputs!.nodeId!;
      assert.ok(
        planText.includes(`"node_id":"${nodeId}"`),
        `完成的任务 ${task.id} 其 nodeId=${nodeId} 应回填进计划`,
      );
      const nodeDir = path.join(userDir, "nodes", nodeId);
      const files = await fse.readdir(nodeDir);
      assert.ok(
        files.some((f) => f.endsWith(".html")),
        `节点 ${nodeId} 应有 HTML 文件，实际：${files.join(",")}`,
      );
    }

    // ---- A4: 失败不阻塞且自动上报聊天（C5，仅当有失败时断言）----
    const failed = tasks.filter((x) => x.status === "failed");
    console.log(`\n[85-learn-plan-prebuild] tasks: ${completed.length} completed / ${failed.length} failed / ${tasks.length} total`);
    if (failed.length > 0) {
      const sessionFiles: string[] = await fse.readdir(path.join(userDir, "sessions"));
      let reported = false;
      for (const f of sessionFiles) {
        try {
          const text = await fse.readFile(path.join(userDir, "sessions", f), "utf8");
          if (failed.some((x) => x.spec?.inputs?.nodeId && text.includes(x.spec.inputs.nodeId!))) {
            reported = true;
            break;
          }
        } catch { /* 跳过读坏的 session */ }
      }
      assert.ok(reported, `失败任务 [${failed.map((x) => x.id).join(",")}] 应在聊天会话里有失败清单上报`);
    }
  });
});
