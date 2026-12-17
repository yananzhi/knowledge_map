import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { runRealCaseAndSaveOnPass } from "./_helpers.js";
import { findEvent } from "../agents/sse-helpers.js";
import { SkipCaseError, type RealMode, dirContainsText } from "./_helpers.js";
import {
  FIXTURE_MAP_B,
  FIXTURE_PAGE_A,
  FIXTURE_PAGE_ZIP_LINEAR,
} from "../test-cases/_fixtures/multi-map/fixtures.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";

/**
 * mm-e06-zip-read (real) — E06 的模型侧：真模型读 B 导入页指纹。
 *
 * P1-2（2026-12-09）：zip-import 种子（A/function+linear 子树导出再导入 B 根）。
 * 真模型在 map-b 跑一 turn，打开两张导入页并回显 h1（KW_A_FUNCTION / KW_ZIP_LINEAR）。
 * 包格式链（V1/V2/损坏/未来版本）与预览绑定由 mock（f06 144 例）与 e2e
 * multi-map-f06-zip.spec.ts 覆盖，本用例只补“导入内容真可用（模型可读）”。
 *
 * 录制：TEST_REAL_MODE=force-real-and-record node --import tsx --test src/test-real/mm-e06-zip-read-real.test.ts
 * 回放：npm run test:real:only-cached（0 token，依赖提交的 recorded-responses.json）
 * 本文件不登记 scripts/test-multi-map.mjs；由 `test:real` scope 自动发现。
 */
describe("mm-e06-zip-read (real)", () => {
  it("real: 真模型读 B 两张导入页指纹", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("mm-e06-zip-read", { realMode }, async (result) => {
        assert.equal(result.steps.length, 1, "应恰好跑完 B 内一 turn");
        const step = result.steps[0];
        assert.ok(findEvent(step.sseEvents, "done"), "应有 done 事件");
        assert.ok(
          step.aiText.includes(FIXTURE_PAGE_A),
          `模型答复应含导入页指纹 ${FIXTURE_PAGE_A}，实际：${JSON.stringify(step.aiText.slice(0, 400))}`,
        );
        assert.ok(
          step.aiText.includes(FIXTURE_PAGE_ZIP_LINEAR),
          `模型答复应含导入子页指纹 ${FIXTURE_PAGE_ZIP_LINEAR}，实际：${JSON.stringify(step.aiText.slice(0, 400))}`,
        );

        // 确定性：B 内确有两个不同节点各持一张导入页（id 不硬编码，内容扫描）。
        const space = resolveDataSpace(resolveLayout(result.dataDir), result.userId);
        const bNodesDir = path.join(space.mapDirOf(FIXTURE_MAP_B), "nodes");
        const holdersA = await findNodesWithPageText(bNodesDir, FIXTURE_PAGE_A);
        const holdersLinear = await findNodesWithPageText(bNodesDir, FIXTURE_PAGE_ZIP_LINEAR);
        assert.ok(holdersA.length >= 1, "B 内应有节点持有 A 指纹导入页");
        assert.ok(holdersLinear.length >= 1, "B 内应有节点持有导入子页");
        assert.deepEqual(
          holdersA.filter((id) => holdersLinear.includes(id)),
          [],
          "两张导入页应在不同节点（包结构完整）",
        );

        // 确定性：B 的 raw-log 含 A 指纹——证明工具确实把导入页字节交给了模型。
        assert.ok(
          await dirContainsText(path.join(space.mapDirOf(FIXTURE_MAP_B), "llm-raw-logs"), FIXTURE_PAGE_A),
          "B 的 raw-log 应含导入页指纹",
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

/** 扫描某图 nodes/*\/ 下 HTML，返回页面含 needle 的节点 id 列表。 */
async function findNodesWithPageText(nodesDir: string, needle: string): Promise<string[]> {
  const hits: string[] = [];
  const entries = await fse.readdir(nodesDir);
  for (const id of entries) {
    const dir = path.join(nodesDir, id);
    let files: string[] = [];
    try {
      files = (await fse.readdir(dir)).filter((f) => f.endsWith(".html"));
    } catch {
      continue;
    }
    for (const file of files) {
      const content = await fse.readFile(path.join(dir, file), "utf-8");
      if (content.includes(needle)) {
        hits.push(id);
        break;
      }
    }
  }
  return hits;
}
