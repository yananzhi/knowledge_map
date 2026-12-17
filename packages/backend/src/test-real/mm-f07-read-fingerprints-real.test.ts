import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runRealCaseAndSaveOnPass } from "./_helpers.js";
import { findEvent } from "../agents/sse-helpers.js";
import { SkipCaseError, type RealMode, dirContainsText } from "./_helpers.js";
import {
  FIXTURE_MAP_A,
  FIXTURE_MAP_B,
  FIXTURE_PAGE_A,
  FIXTURE_PAGE_B,
} from "../test-cases/_fixtures/multi-map/fixtures.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";

/**
 * multi-map-f07-read (real) — E03 的模型侧：真模型分别读 A/B 页面指纹。
 *
 * P0-1 首片（2026-12-08）：此前 E03–E08 的 PASS 只覆盖真后端+真前端+真磁盘，
 * 从未发生过真实模型调用。本用例让真模型在 map-a / map-b 各跑一 turn，
 * 打开同名 function 节点的介绍页并回显 h1（两图指纹不同，串图即红）。
 *
 * 运行：
 *   录制：TEST_REAL_MODE=force-real-and-record node --import tsx --test src/test-real/mm-f07-read-fingerprints-real.test.ts
 *   回放：npm run test:real:only-cached（0 token，依赖提交的 recorded-responses.json）
 *
 * 注意：get_node 是 silent 工具，不产生 tool_call_start/end SSE，
 * 故不断言 toolCalls，改为 aiText 回显 + 落盘 raw-log 双通道验证。
 * 本文件不登记进 scripts/test-multi-map.mjs（f07/f08/release 组保持 mock、免凭据可跑）；
 * 由 `test:real` scope 自动发现。
 */
describe("multi-map-f07-read-fingerprints (real)", () => {
  it("real: 真模型分别读 A/B 图函数页指纹且不串图", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("mm-f07-read-fingerprints", { realMode }, async (result) => {
        assert.equal(result.steps.length, 2, "应恰好跑完 A/B 两 turns");

        // 通道一（模型行为）：aiText 回显本图指纹、不含另一图指纹。
        const expectations = [
          { mapId: FIXTURE_MAP_A, own: FIXTURE_PAGE_A, other: FIXTURE_PAGE_B },
          { mapId: FIXTURE_MAP_B, own: FIXTURE_PAGE_B, other: FIXTURE_PAGE_A },
        ] as const;
        for (let i = 0; i < expectations.length; i++) {
          const { mapId, own, other } = expectations[i];
          const step = result.steps[i];
          assert.ok(findEvent(step.sseEvents, "done"), `step[${i}](${mapId}) 应有 done 事件`);
          assert.ok(
            step.aiText.includes(own),
            `step[${i}](${mapId}) 的模型答复应含本图指纹 ${own}，实际：${JSON.stringify(step.aiText.slice(0, 300))}`,
          );
          assert.ok(
            !step.aiText.includes(other),
            `step[${i}](${mapId}) 的模型答复不应含另一图指纹 ${other}（串图），实际：${JSON.stringify(step.aiText.slice(0, 300))}`,
          );
        }

        // 通道二（确定性）：turn 落盘的 llm-raw-log 里含对应指纹——证明工具确实
        // 把该图字节交给了模型（aiText 回显可能是猜的，raw-log 不是）。
        const space = resolveDataSpace(resolveLayout(result.dataDir), result.userId);
        for (const { mapId, own } of expectations) {
          const rawLogDir = path.join(space.mapDirOf(mapId), "llm-raw-logs");
          assert.ok(
            await dirContainsText(rawLogDir, own),
            `${mapId} 的 raw-log 应含本图指纹 ${own}`,
          );
        }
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
