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
  FIXTURE_PAGE_A,
  FIXTURE_PAGE_B,
} from "../test-cases/_fixtures/multi-map/fixtures.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";

/**
 * mm-e02-shared-llm (real) — E02 的模型侧：双图各一 turn + 共享模型可观察。
 *
 * P1-2（2026-12-09）：two-maps 种子；A/B 各读自家指纹。断言：
 *   1. 两 turn 都成功且回显自家指纹（模型在双图可用）；
 *   2. 两图 raw-log 的 Model 行一致且非空（同一共享设置模型；与机器无关，不断言具体名）；
 *   3. 会话按图隔离（各图 chat-sessions 有自家 turn 记录）。
 * 边界：active-LLM 中途切换跟随需 turn 间改配置的 harness，未覆盖（runCase 单次 setup）。
 * 导航/归档 UI 由 e2e multi-map-f02-navigation / multi-map-f03-archive 覆盖。
 *
 * 录制：TEST_REAL_MODE=force-real-and-record node --import tsx --test src/test-real/mm-e02-shared-llm-real.test.ts
 * 回放：npm run test:real:only-cached（0 token，依赖提交的 recorded-responses.json）
 * 本文件不登记 scripts/test-multi-map.mjs；由 `test:real` scope 自动发现。
 */
describe("mm-e02-shared-llm (real)", () => {
  it("real: 双图 turn 成功 + 同一共享模型 + 会话隔离", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("mm-e02-shared-llm", { realMode }, async (result) => {
        assert.equal(result.steps.length, 2, "应恰好跑完 A/B 两 turns");
        const space = resolveDataSpace(resolveLayout(result.dataDir), result.userId);

        const expectations = [
          { mapId: FIXTURE_MAP_A, own: FIXTURE_PAGE_A },
          { mapId: FIXTURE_MAP_B, own: FIXTURE_PAGE_B },
        ] as const;
        const models: string[] = [];
        for (let i = 0; i < expectations.length; i++) {
          const { mapId, own } = expectations[i];
          const step = result.steps[i];
          assert.ok(findEvent(step.sseEvents, "done"), `step[${i}](${mapId}) 应有 done 事件`);
          assert.ok(
            step.aiText.includes(own),
            `step[${i}](${mapId}) 应回显本图指纹，实际：${JSON.stringify(step.aiText.slice(0, 200))}`,
          );

          // 共享模型：本图 raw-log 的 Model 行。
          const rawLogDir = path.join(space.mapDirOf(mapId), "llm-raw-logs");
          const model = await readModelFromRawLogs(rawLogDir);
          assert.ok(model, `${mapId} 的 raw-log 应有 Model 行`);
          models.push(model as string);

          // 会话隔离：本图有且仅本轮会话，且含本 turn 的用户消息。
          const sessionsDir = path.join(space.mapDirOf(mapId), "chat-sessions");
          const sessionFiles = (await fse.readdir(sessionsDir)).filter((f) => f.endsWith(".json") && !f.startsWith("_"));
          assert.equal(sessionFiles.length, 1, `${mapId} 应恰有一个会话文件`);
          const session = await fse.readJson(path.join(sessionsDir, sessionFiles[0]));
          const userTexts = (session.messages ?? [])
            .filter((m: { role?: string }) => m.role === "user")
            .map((m: { content?: unknown }) => JSON.stringify(m.content ?? ""));
          assert.ok(
            userTexts.some((text: string) => text.includes("页面标题")),
            `${mapId} 会话应含本 turn 用户消息`,
          );
        }
        assert.equal(models[0], models[1], `两图应使用同一共享模型，实际：${models.join(" vs ")}`);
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

/** 读某目录 raw-log（可能被改名，逐个试）中的首个 `Model: xxx` 行。
 * 带重扫：会话标题是异步真实 LLM 调用（回放下也不例外），落盘后改名 `.log` 文件；
 * 改名若落在 readdir→readFile 之间即 ENOENT（与 dirContainsText 同类 TOCTOU）。 */
async function readModelFromRawLogs(dir: string): Promise<string | null> {
  if (!(await fse.pathExists(dir))) return null;
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const file of await fse.readdir(dir)) {
      let content: string;
      try {
        content = await fse.readFile(path.join(dir, file), "utf-8");
      } catch {
        continue;
      }
      const match = /^  Model: (.+)$/m.exec(content);
      if (match) return match[1].trim();
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return null;
}
