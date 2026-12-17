import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { runRealCaseAndSaveOnPass } from "./_helpers.js";
import { findEvent } from "../agents/sse-helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
import {
  FIXTURE_MAP_A,
  FIXTURE_MAP_B,
  FIXTURE_NODE_ID,
  FIXTURE_PAGE_A,
  FIXTURE_PAGE_B,
} from "../test-cases/_fixtures/multi-map/fixtures.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";
import { readOperation } from "../services/knowledge-maps/operation-service.js";
import { finalizePublish, recoverOperation } from "../services/knowledge-maps/publish-service.js";

/**
 * multi-map-f08-recovery (real) — F08/R02 的模型侧：崩溃中段后模型照常读写，
 * 重启恢复可接续。
 *
 * P2-3d：种子 two-maps-crash 把一次 copy 发布到 committing（内容已落盘，
 * finalize 未跑——模拟 finalize 前崩溃）。两 turn：A 内验证源完整、B 内验证
 * 副本可读；随后确定性部分跑恢复（resumed + finalize → completed）并核对两图。
 *
 * 诚实边界：
 *   · 模型侧只验“崩溃残留不影响读写”：工具读写走磁盘内容，不感知操作记录状态；
 *     恢复动作本身（recover/finalize）是确定性代码路径，由本用例的确定性断言覆盖，
 *     与 transfer-release.test.ts 的故障注入分工（彼处穷举断点，此处走真实 turn）。
 *   · 不模拟真进程 kill（见 P2-3e R02 进程级注入的边界记录）。
 *
 * 录制：TEST_REAL_MODE=force-real-and-record node --import tsx --test src/test-real/mm-f08-recovery-real.test.ts
 * 回放：npm run test:real:only-cached（0 token，依赖提交的 recorded-responses.json）
 * 本文件不登记 scripts/test-multi-map.mjs（mock 组保持免凭据）；由 `test:real` scope 自动发现。
 */
describe("multi-map-f08-recovery (real)", () => {
  it("real: 崩溃中段后两图可读，恢复接续完成", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("mm-f08-recovery", { realMode }, async (result) => {
        assert.equal(result.steps.length, 2, "应跑完 A、B 各一 turn");
        for (const step of result.steps) {
          assert.ok(findEvent(step.sseEvents, "done"), "每 turn 应有 done 事件");
        }

        // 模型行为 A：报告源完整（含节点 ID 与 A 指纹）。
        const stepA = result.steps[0];
        assert.ok(
          stepA.aiText.includes(FIXTURE_NODE_ID),
          `A turn 答复应含源节点 ID，实际：${JSON.stringify(stepA.aiText.slice(0, 400))}`,
        );
        assert.ok(
          stepA.aiText.includes(FIXTURE_PAGE_A),
          `A turn 答复应含 A 指纹 ${FIXTURE_PAGE_A}，实际：${JSON.stringify(stepA.aiText.slice(0, 400))}`,
        );

        // 模型行为 B：报告副本可读（含副本 ID 与 A 指纹，排除 B 自有页）。
        const stepB = result.steps[1];
        assert.ok(
          stepB.aiText.includes("function-n2"),
          `B turn 答复应含副本节点 ID function-n2，实际：${JSON.stringify(stepB.aiText.slice(0, 400))}`,
        );
        assert.ok(
          stepB.aiText.includes(FIXTURE_PAGE_A),
          `B turn 答复应含副本页指纹 ${FIXTURE_PAGE_A}，实际：${JSON.stringify(stepB.aiText.slice(0, 400))}`,
        );

        // 确定性：崩溃态（操作 committing，内容已落盘）。
        const space = resolveDataSpace(resolveLayout(result.dataDir), result.userId);
        const opFiles = (await fse.readdir(space.operationsDir)).filter(
          (f) => f.endsWith(".json") && !f.endsWith(".preview.json"),
        );
        assert.equal(opFiles.length, 1, "应恰好一条操作记录");
        const operationId = opFiles[0].slice(0, -".json".length);
        assert.equal((await readOperation(space, operationId))?.status, "committing");

        // 确定性：重启恢复可接续 → completed，两图与 B 自有页无损。
        assert.equal(await recoverOperation(space, operationId), "resumed");
        const previewFile = await fse.readJson(space.operationPreviewPathOf(operationId));
        await finalizePublish(space, operationId, {
          summary: previewFile.preview.summary ?? null,
          objects: previewFile.preview.objects ?? [],
        });
        assert.equal((await readOperation(space, operationId))?.status, "completed");
        const copied = await fse.readFile(
          path.join(space.mapDirOf(FIXTURE_MAP_B), "nodes", "function-n2", "intro.html"),
          "utf-8",
        );
        assert.ok(copied.includes(FIXTURE_PAGE_A), "恢复后副本页应含 A 指纹");
        const own = await fse.readFile(
          path.join(space.mapDirOf(FIXTURE_MAP_B), "nodes", FIXTURE_NODE_ID, "intro.html"),
          "utf-8",
        );
        assert.ok(own.includes(FIXTURE_PAGE_B), "B 自有页应保持 B 指纹");
        assert.equal(
          await fse.pathExists(path.join(space.mapDirOf(FIXTURE_MAP_A), "nodes", FIXTURE_NODE_ID)),
          true,
          "A 源节点应完整保留（复制非移入）",
        );
      });
    } catch (err) {
      if (err instanceof SkipCaseError) {
        t.skip(err.message);
        return;
      }
      throw err;
    }
  });
});
