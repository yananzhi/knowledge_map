import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { runOrchestrator } from "../agents/orchestrator/orchestrator.js";
import { cancelBatchJob } from "../agents/orchestrator/background-batch.js";
import { resumeAllBatches } from "../agents/orchestrator/resume.js";
import { resolveRealLLMConfig } from "./_helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";
import {
  createTwoMapsV1,
  FIXTURE_MAP_A,
  FIXTURE_MAP_B,
} from "../test-cases/_fixtures/multi-map/fixtures.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { createOperationPreview } from "../services/knowledge-maps/preview-service.js";
import { ensureTransferHandlers } from "../services/map-transfer/transfer-service.js";
import { isMapErrorCode } from "../services/knowledge-maps/catalog-service.js";
import type { TaskBatch } from "@knowledge-world/shared";
import { createHash } from "node:crypto";

/** 递归快照目录（相对路径 → sha256），用于断言“某图零写入”。 */
async function snapshotTree(rootDir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await fse.readdir(dir, { withFileTypes: true })) {
      const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs, rel);
      } else if (entry.isFile()) {
        const content = await fse.readFile(abs);
        out[rel] = createHash("sha256").update(content).digest("hex");
      }
    }
  };
  await walk(rootDir, "");
  return out;
}

/**
 * mm-r04-batch-attr-real.test.ts — R04 真实后台任务归属（live-only，不录制）。
 *
 * 形态仿 41-long-task-batch-page-gen（直调 runOrchestrator；分类器按“无 runRealCase 调用”
 * 自动归 live 桶；每次执行都打真实 LLM，只在 test:real:live 跑）：
 *   1. V1 双图种子，A 起真批量（parentNodeId 钉 function，concurrency 1）；
 *   2. 等 planner 分解出任务后，对触及节点做 move 预览 → 断 BATCH_INTERSECT；
 *   3. cancelBatchJob 停止 → 断 failed；重预览 move → 成功 → 确认 → 断 A/B 终态；
 *   4. 断 B 无批次输出（batch nodeIds ∩ B 节点 = ∅；B/tasks 无新增 batch 文件）；
 *   5. resumeAllBatches → 断 cancel 批次仍 failed、无复活。
 *
 * 注意：批量 promise 必须 settle（cancel 后 await，finally 加超时兜底），否则 runner 挂起。
 * 无完整 real_llm 对象配置时沿 41 号先例 warn + return（env_default  resolving 不出 base_url）。
 */
describe("mm-r04-batch-attr (real, live)", () => {
  it("real: 真批量归属 A、相交移入被拦、停止后重预览成功", async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) {
      console.warn("跳过：real_llm 配置为 env_default，需 test-config.json 的 real_llm 对象");
      return;
    }
    const llmConfig = {
      protocol: realCfg.protocol,
      provider: realCfg.provider ?? "anthropic",
      model: realCfg.model,
      api_key: realCfg.api_key,
      base_url: realCfg.base_url,
      proxy_url: realCfg.proxy_url,
      openai_store: realCfg.openai_store,
      max_tokens: 4096,
    };

    const TEST_DIR = path.join(process.cwd(), "data-test-mm-r04-batch");
    const USER = "default";
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    let keepDirForDebug = false;

    const settleOrchestrator = async (
      pending: Promise<unknown> | null,
      batchId: string | null,
      mapsDir: string,
    ): Promise<void> => {
      if (!pending) return;
      if (batchId) {
        await cancelBatchJob(FIXTURE_MAP_A, mapsDir, batchId).catch(() => undefined);
      }
      await Promise.race([
        pending.then(
          () => undefined,
          () => undefined,
        ),
        new Promise((resolve) => setTimeout(resolve, 120_000)),
      ]);
    };

    let orchPromise: Promise<unknown> | null = null;
    let batchId: string | null = null;
    try {
      await createTwoMapsV1(TEST_DIR, USER);
      const layout = resolveLayout(TEST_DIR);
      const space = resolveDataSpace(layout, USER);
      const batchService = new TaskBatchService(space.mapsDir);
      // B 快照：批次在 A 跑，本测试不对 B 做任何确认写入 → B 文件树必须字节级不变。
      // （不能用“batch nodeIds ∩ B 节点”判泄漏：parentId 等挂载点在两图同名是合法的。）
      const bBefore = await snapshotTree(space.mapDirOf(FIXTURE_MAP_B));

      orchPromise = runOrchestrator({
        userId: FIXTURE_MAP_A,
        dataDir: space.mapsDir,
        userRequest: "在函数（function）节点下创建两个介绍子页：分数的初步认识、小数的初步认识，每个子页都要有介绍 HTML。",
        parentSessionId: "r04-sess-1",
        parentNodeId: "function",
        llmConfig,
        maxOutputTokens: 4096,
        concurrency: 1,
      });

      // 等 planner 分解：A/tasks 出现含任务触点的合法批次（10 分钟上限）。
      const deadline = Date.now() + 10 * 60 * 1000;
      let batch: TaskBatch | null = null;
      while (Date.now() < deadline) {
        const ids = await batchService.listBatches(FIXTURE_MAP_A);
        for (const id of ids) {
          let candidate: TaskBatch | null = null;
          try {
            candidate = await batchService.readBatch(FIXTURE_MAP_A, id);
          } catch {
            continue; // 种子 marker / 半写文件跳过
          }
          const tasks = Object.values(candidate.tasks);
          if (tasks.length === 0) continue;
          const hasTouches = tasks.some(
            (t) => t.spec.inputs.nodeId !== undefined || t.spec.inputs.parentId !== undefined,
          );
          if (hasTouches) {
            batch = candidate;
            break;
          }
        }
        if (batch) break;
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
      assert.ok(batch, "10 分钟内 planner 未分解出带节点触点的任务");
      batchId = batch.batchId;

      // 自适应取相交节点：batch 触点 ∩ A 现有节点（planner 若完全无视 parent，按实际触点走）。
      const aNodes = await fse.readdir(path.join(space.mapDirOf(FIXTURE_MAP_A), "nodes"));
      const touched = new Set<string>();
      for (const task of Object.values(batch.tasks)) {
        const { nodeId, parentId } = task.spec.inputs;
        if (typeof nodeId === "string") touched.add(nodeId);
        if (typeof parentId === "string") touched.add(parentId);
        for (const id of task.result?.artifacts.updatedNodeIds ?? []) touched.add(id);
      }
      const existingTouched = [...touched].filter((id) => aNodes.includes(id));
      assert.ok(
        existingTouched.length > 0,
        `批次触点 ${JSON.stringify([...touched])} 与 A 现有节点无交集，无法构造相交移入`,
      );
      const moveRoot = existingTouched[0];

      // 相交移入预览 → 必须 BATCH_INTERSECT。
      ensureTransferHandlers();
      await assert.rejects(
        () =>
          createOperationPreview(layout, USER, {
            type: "move",
            source_map_id: FIXTURE_MAP_A,
            target_map_id: FIXTURE_MAP_B,
            parent_id: "root",
            input: { roots: [moveRoot] },
          }),
        (err: unknown) => isMapErrorCode(err, "BATCH_INTERSECT"),
        "运行中批次相交时 move 预览应被 BATCH_INTERSECT",
      );

      // 停止 → 终态 failed → 重预览放行。
      const cancelled = await cancelBatchJob(FIXTURE_MAP_A, space.mapsDir, batchId);
      assert.equal(cancelled.batchId, batchId);
      await orchPromise;
      const settled = await batchService.readBatch(FIXTURE_MAP_A, batchId);
      assert.equal(settled.status, "failed", "cancel 后批次应以 failed 结算");
      const retry = await createOperationPreview(layout, USER, {
        type: "move",
        source_map_id: FIXTURE_MAP_A,
        target_map_id: FIXTURE_MAP_B,
        parent_id: "root",
        input: { roots: [moveRoot] },
      });
      assert.ok(retry.preview.preview_token, "停止后重预览应成功");

      // B 无批次输出：B 文件树字节级不变（批次只在 A 跑；本测试未确认任何移入）。
      const bAfter = await snapshotTree(space.mapDirOf(FIXTURE_MAP_B));
      assert.deepEqual(bAfter, bBefore, "B 图文件树应字节级不变（批次输出不得落入 B）");
      const bBatchFiles = (await batchService.listBatches(FIXTURE_MAP_B)).filter((id) => id !== "batch-1");
      assert.deepEqual(bBatchFiles, [], "B/tasks 不应有批次文件（种子 marker 除外）");

      // 重启恢复：cancel 批次不复活。
      await resumeAllBatches(TEST_DIR);
      const afterResume = await batchService.readBatch(FIXTURE_MAP_A, batchId);
      assert.equal(afterResume.status, "failed", "重启后 cancel 批次应保持 failed");
    } catch (err) {
      keepDirForDebug = true;
      console.warn(`R04-real 失败，诊断目录保留：${TEST_DIR}`);
      throw err;
    } finally {
      const layout = resolveLayout(TEST_DIR);
      const space = resolveDataSpace(layout, USER);
      await settleOrchestrator(orchPromise, batchId, space.mapsDir);
      if (!keepDirForDebug) {
        await removeDirWithRetry(TEST_DIR);
      }
    }
  });
});
