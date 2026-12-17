/**
 * P0-3 端到端（keyless）：refresh 在 hash 失配下仍回放录制，并只在 saveRecording
 * 被调用时把 prompt_hash 刷成现算值。
 *
 * 不需要真 LLM：refresh 分支走 createMockModel（录制回放），全程无出站。
 * 但 runCase 的 real 模式要复用 run 装配，需 test-config.json 在位；缺失则 skip，
 * 保证无配置的 CI 不会因本用例变红。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { runCase, runCaseStreaming } from "./run-case.js";
import { loadTestConfig } from "./test-config.js";
import { loadRecordedResponses } from "./recording-model.js";

const STALE_HASH = "sha256:0000000000000000000000000000000000000000000000000000000000000000";

describe("refresh mode (P0-3, keyless replay despite hash mismatch)", () => {
  let tmpRoot: string;
  let caseDir: string;
  let workDir: string;

  beforeEach(async () => {
    tmpRoot = await fse.mkdtemp(path.join(os.tmpdir(), "refresh-"));
    caseDir = path.join(tmpRoot, "case");
    workDir = path.join(tmpRoot, "work");
    await fse.ensureDir(caseDir);
    await fse.writeJson(path.join(caseDir, "case.json"), {
      id: "case-refresh",
      mode: "mock",
      steps: [{ user_message: "hi" }],
    });
    // 录制：hash 故意过期，rounds 是"唯一真相"——refresh 必须照放。
    await fse.writeJson(path.join(caseDir, "recorded-responses.json"), {
      version: 2,
      recorded_at: "2020-01-01T00:00:00.000Z",
      llm_model: "recorded-model",
      prompt_hash: STALE_HASH,
      steps: [
        {
          user_message: "hi",
          selected_node_id: null,
          rounds: [{ response: { text: "来自录制的回复" } }],
        },
      ],
    });
  });

  afterEach(async () => {
    await fse.remove(tmpRoot);
  });

  async function requireConfig(t: { skip: (m?: string) => void }): Promise<boolean> {
    const cfg = await loadTestConfig();
    if (!cfg?.real_llm || cfg.real_llm === "env_default") {
      t.skip("无 test-config.json real_llm 配置：refresh 也需要 run 装配（不发请求）");
      return false;
    }
    return true;
  }

  it("hash 失配仍回放录制文本（不打真机），写盘前文件不被改", async (t) => {
    if (!(await requireConfig(t))) return;

    const result = await runCase(caseDir, {
      forceMode: "real",
      realMode: "refresh",
      dataRootDir: workDir,
    });

    // 回放成功：文本来自录制，而非真机/空响应。
    assert.equal(result.steps[0].aiText, "来自录制的回复");

    // P0-2：refresh 默认推迟写盘 ⇒ 文件仍是旧 hash。
    const stillStale = await loadRecordedResponses(caseDir);
    assert.equal(stillStale?.prompt_hash, STALE_HASH, "未调 saveRecording 时不得改写 hash");
  });

  it("saveRecording 调用后 hash 刷成现算值，steps 原样保留", async (t) => {
    if (!(await requireConfig(t))) return;

    const result = await runCase(caseDir, {
      forceMode: "real",
      realMode: "refresh",
      dataRootDir: workDir,
    });
    assert.equal(typeof result.saveRecording, "function", "refresh 应挂载 saveRecording");
    await result.saveRecording!();

    const refreshed = await loadRecordedResponses(caseDir);
    assert.ok(refreshed, "录制文件应存在");
    assert.notEqual(refreshed.prompt_hash, STALE_HASH, "hash 应被刷新");
    assert.ok(refreshed.prompt_hash.startsWith("sha256:"), "hash 形态保持 sha256: 前缀");
    // 没打真机 ⇒ provider/模型标签保持原样（不同代理对同一模型写法不同，refresh 不该改它）
    assert.equal(refreshed.llm_model, "recorded-model", "refresh 必须保留既有 llm_model");
    // steps 原样保留（refresh 不改 transcript）
    assert.equal(refreshed.steps.length, 1);
    assert.deepEqual(refreshed.steps[0].rounds, [{ response: { text: "来自录制的回复" } }]);
    // 元数据也刷新
    assert.notEqual(refreshed.recorded_at, "2020-01-01T00:00:00.000Z");
  });

  it("无录制时 refresh 与 only-cached 同样 skip（绝不凭空造 transcript）", async (t) => {
    if (!(await requireConfig(t))) return;
    await fse.remove(path.join(caseDir, "recorded-responses.json"));

    await assert.rejects(
      () => runCase(caseDir, { forceMode: "real", realMode: "refresh", dataRootDir: workDir }),
      /Skipped: no recording/,
    );
  });

  it("流式入口（cli.ts 手动跑用）：refresh 直接写回新 hash（无断言回调通道）", async (t) => {
    if (!(await requireConfig(t))) return;

    const types: string[] = [];
    for await (const e of runCaseStreaming(caseDir, {
      forceMode: "real",
      realMode: "refresh",
      dataRootDir: workDir,
    })) {
      types.push((e as { type?: string }).type ?? "?");
    }
    // 流过去了录制文本
    assert.ok(types.includes("text"), `SSE 应含 text 事件，实际: ${types.join(",")}`);
    assert.ok(types.includes("done") || types.includes("test-result"), "流应正常收尾");

    const refreshed = await loadRecordedResponses(caseDir);
    assert.ok(refreshed, "录制文件应存在");
    assert.notEqual(refreshed.prompt_hash, STALE_HASH, "hash 应被刷新");
    assert.equal(refreshed.llm_model, "recorded-model", "refresh 必须保留既有 llm_model");
    assert.deepEqual(refreshed.steps[0].rounds, [{ response: { text: "来自录制的回复" } }]);
  });
});
