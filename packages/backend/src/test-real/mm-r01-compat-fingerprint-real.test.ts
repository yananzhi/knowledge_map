import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { runRealCaseAndSaveOnPass } from "./_helpers.js";
import { findEvent } from "../agents/sse-helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
import {
  FIXTURE_MAP_B,
  FIXTURE_NODE_ID,
} from "../test-cases/_fixtures/multi-map/fixtures.js";
import {
  legacyUserDir,
  resolveDataSpace,
  resolveLayout,
} from "../services/knowledge-maps/paths.js";
import { LEGACY_MAP_ID } from "../services/knowledge-maps/layout-migration.js";
import { readFixtureCatalog } from "../test-cases/_fixtures/multi-map/fixtures.js";

const FINGERPRINT = "R01_MIGRATED_OK";

/**
 * mm-r01-compat-fingerprint (real) — R01 的模型侧：真模型在兼容图写入指纹。
 *
 * P1-2（2026-12-09）：migrated-v0 种子；模型在 map-legacy 的 function 下新建子节点并写指纹页。
 * 版本链/中断/损坏/未来版本/无 Git 的确定性矩阵已有 mock（layout-migration 系），本用例只补
 * “迁移后兼容图真实可用 + 原数据可恢复” 的模型侧证据。
 * 断言：done + create_node 被調 + 指纹落盘（子节点 id 模糊找）+ 清单仅含兼容图与显式 B 图 +
 * 旧目录 map.json 可读 + 兼容图 git 历史存在。
 *
 * 录制：TEST_REAL_MODE=force-real-and-record node --import tsx --test src/test-real/mm-r01-compat-fingerprint-real.test.ts
 * 回放：npm run test:real:only-cached（0 token，依赖提交的 recorded-responses.json）
 * 本文件不登记 scripts/test-multi-map.mjs；由 `test:real` scope 自动发现。
 */
describe("mm-r01-compat-fingerprint (real)", () => {
  it("real: 兼容图建子节点写指纹 + 清单/旧目录/git 可恢复", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("mm-r01-compat-fingerprint", { realMode }, async (result) => {
        assert.equal(result.steps.length, 1, "应恰好跑完一 turn");
        const step = result.steps[0];
        assert.ok(findEvent(step.sseEvents, "done"), "应有 done 事件");
        assert.ok(
          step.toolCalls.some((call) => call.tool_name === "create_node"),
          `模型应调用 create_node 建子节点，实际工具：${JSON.stringify(step.toolCalls.map((c) => c.tool_name))}`,
        );

        const layout = resolveLayout(result.dataDir);
        const space = resolveDataSpace(layout, result.userId);
        const compatDir = space.mapDirOf(LEGACY_MAP_ID);

        // 指纹落盘：function 的子节点（含一层孙）任一 HTML 含指纹。
        const foundAt = await findFingerprintUnder(compatDir, FIXTURE_NODE_ID, FINGERPRINT);
        assert.ok(foundAt, `兼容图 function 子树下应有含 ${FINGERPRINT} 的页面`);

        // 清单：迁移只登记兼容图（legacy:true），B 是种子显式建的，无多余项。
        const catalog = await readFixtureCatalog(space.catalogPath);
        assert.deepEqual(
          catalog.maps.map((m) => m.id).sort(),
          [LEGACY_MAP_ID, FIXTURE_MAP_B].sort(),
          "清单应恰为兼容图 + 显式 B 图",
        );
        const compatEntry = catalog.maps.find((m) => m.id === LEGACY_MAP_ID);
        assert.equal(compatEntry?.legacy, true, "兼容图应标记 legacy");
        assert.equal(catalog.compat_map_id, LEGACY_MAP_ID, "compat_map_id 应指向兼容图");

        // 原数据可恢复：旧目录 map.json 可读。
        const legacyMap = await fse.readJson(path.join(legacyUserDir(result.dataDir, result.userId), "map.json"));
        assert.equal(legacyMap.id, "root", "旧目录 map.json 应可读");

        // git 历史随迁：兼容图是 git 仓库且有提交。
        const { simpleGit } = await import("simple-git");
        const git = simpleGit(compatDir);
        assert.equal(await git.checkIsRepo(), true, "兼容图应是 git 仓库");
        const log = await git.log({ maxCount: 1 });
        assert.ok(log.latest?.hash, "兼容图应有 git 提交");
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

/** 在父节点 children（含一层孙）的 HTML 里找指纹，返回命中的节点 id 或 null。 */
async function findFingerprintUnder(
  mapDir: string,
  parentId: string,
  needle: string,
): Promise<string | null> {
  const parent = await fse.readJson(path.join(mapDir, "nodes", parentId, "node.json"));
  const childIds: string[] = parent.children ?? [];
  const candidates = [...childIds];
  for (const childId of childIds) {
    try {
      const child = await fse.readJson(path.join(mapDir, "nodes", childId, "node.json"));
      for (const grandId of child.children ?? []) candidates.push(grandId);
    } catch {
      continue;
    }
  }
  for (const id of candidates) {
    let files: string[] = [];
    try {
      files = (await fse.readdir(path.join(mapDir, "nodes", id))).filter((f) => f.endsWith(".html"));
    } catch {
      continue;
    }
    for (const file of files) {
      const content = await fse.readFile(path.join(mapDir, "nodes", id, file), "utf-8");
      if (content.includes(needle)) return id;
    }
  }
  return null;
}
