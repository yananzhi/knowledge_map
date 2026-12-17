import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { runRealCaseAndSaveOnPass } from "./_helpers.js";
import { findEvent } from "../agents/sse-helpers.js";
import { SkipCaseError, type RealMode, dirContainsText } from "./_helpers.js";
import {
  FIXTURE_NODE_ID,
  FIXTURE_PAGE_E07_LEGACY,
  FIXTURE_REPLICA_NAME,
  readFixtureCatalog,
} from "../test-cases/_fixtures/multi-map/fixtures.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";

const FINGERPRINT = "E07_REPLICA_OK";

/**
 * mm-e07-replica-write (real) — E07 的模型侧：真模型在接入副本读链并写页。
 *
 * P1-2（2026-12-09）：legacy-import 种子；副本 id 随机，用例以 `@接入副本` 别名引用
 *（run-case 按清单显示名解析，见 run-case.ts resolveMapAliasByName）。
 * 断言：done + 旧链解析到副本内容（aiText 含旧指纹）+ create_node 被調 +
 * 指纹页落盘（子 id 模糊找）+ 本次 turn 用的模型 = 共享设置 active 模型。
 * Electron 原生目录选择 + 归档恢复循环由 e2e multi-map-e07-desktop-import 覆盖。
 *
 * 录制：TEST_REAL_MODE=force-real-and-record node --import tsx --test src/test-real/mm-e07-replica-write-real.test.ts
 * 回放：npm run test:real:only-cached（0 token，依赖提交的 recorded-responses.json）
 * 本文件不登记 scripts/test-multi-map.mjs；由 `test:real` scope 自动发现。
 */
describe("mm-e07-replica-write (real)", () => {
  it("real: 副本读旧链 + 写指纹页 + 共享模型", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("mm-e07-replica-write", { realMode }, async (result) => {
        assert.equal(result.steps.length, 1, "应恰好跑完一 turn");
        const step = result.steps[0];
        assert.ok(findEvent(step.sseEvents, "done"), "应有 done 事件");
        assert.ok(
          step.toolCalls.some((call) => call.tool_name === "create_node"),
          `模型应调用 create_node 建子节点，实际工具：${JSON.stringify(step.toolCalls.map((c) => c.tool_name))}`,
        );
        assert.ok(
          step.aiText.includes(FIXTURE_PAGE_E07_LEGACY),
          `模型应报旧链指向的副本页指纹，实际：${JSON.stringify(step.aiText.slice(0, 400))}`,
        );

        const layout = resolveLayout(result.dataDir);
        const space = resolveDataSpace(layout, result.userId);
        const catalog = await readFixtureCatalog(space.catalogPath);
        const replica = catalog.maps.find((m) => m.name === FIXTURE_REPLICA_NAME);
        assert.ok(replica, "清单应有接入副本");
        const replicaDir = space.mapDirOf(replica.id);

        // 指纹落盘：function 的子节点（含一层孙）任一 HTML 含指纹。
        const foundAt = await findFingerprintUnder(replicaDir, FIXTURE_NODE_ID, FINGERPRINT);
        assert.ok(foundAt, `副本 function 子树下应有含 ${FINGERPRINT} 的页面`);

        // 共享配置：本次 turn 的模型 = 共享设置 active 模型。
        const settings = await fse.readJson(space.settingsConfigPath);
        const activeName: string | undefined = settings.active_llm;
        const expectedModel: string | undefined = activeName
          ? settings.llms?.[activeName]?.model
          : undefined;
        assert.ok(expectedModel, "共享设置应有 active 模型");
        assert.ok(
          await dirContainsText(
            path.join(replicaDir, "llm-raw-logs"),
            `Model: ${expectedModel}`,
          ),
          `副本 raw-log 应含共享模型 Model: ${expectedModel}`,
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
