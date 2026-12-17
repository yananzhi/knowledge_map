/**
 * P1-6 集成（keyless）：strict 分歧必须穿透 agent-flow 到达 runCase 调用方。
 *
 * 手段：临时用例 + 手写录制——录制说 create_node 成功，但回放时 parent_id 指向
 * 不存在的父节点，工具真实执行必定失败（accepted/result 与录制不一致）。
 * strict 下必须抛 ReplayDivergenceError；若 agent-flow 把 onStepResult 的抛错吞了，
 * 本用例会绿（断言收不到错）→ 直接暴露接线 bug。
 *
 * 需要 test-config.json（real 模式装配；只回放，不发 LLM 请求）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { runCase } from "./run-case.js";
import { loadTestConfig } from "./test-config.js";
import { ReplayDivergenceError } from "./replay-divergence.js";

describe("strictToolResults integration (P1-6)", () => {
  let tmpRoot: string;
  let caseDir: string;
  let workDir: string;

  beforeEach(async () => {
    tmpRoot = await fse.mkdtemp(path.join(os.tmpdir(), "strict-"));
    caseDir = path.join(tmpRoot, "case");
    workDir = path.join(tmpRoot, "work");
    await fse.ensureDir(caseDir);
    await fse.writeJson(path.join(caseDir, "case.json"), {
      id: "case-strict",
      mode: "mock",
      steps: [{ user_message: "建个节点", selected_node_id: "math" }],
    });
    // 录制：round0 调 create_node（parent 不存在），round1 收尾文本；
    // toolResults 谎称成功——回放必现分歧。
    await fse.writeJson(path.join(caseDir, "recorded-responses.json"), {
      version: 2,
      recorded_at: "2020-01-01T00:00:00.000Z",
      llm_model: "recorded-model",
      prompt_hash: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
      steps: [
        {
          user_message: "建个节点",
          selected_node_id: "math",
          rounds: [
            {
              response: {
                toolCalls: [{
                  toolName: "create_node",
                  args: { node_id: "strict-probe", node_label: "探针", parent_id: "no-such-parent" },
                }],
              },
              toolResults: [{
                toolName: "create_node",
                args: { node_id: "strict-probe", node_label: "探针", parent_id: "no-such-parent" },
                accepted: true,
                result: "success",
              }],
            },
            { response: { text: "好了" } },
          ],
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
      t.skip("无 test-config.json real_llm 配置");
      return false;
    }
    return true;
  }

  it("strict 下真实分歧 → 抛 ReplayDivergenceError（穿透 agent-flow）", async (t) => {
    if (!(await requireConfig(t))) return;
    await assert.rejects(
      () => runCase(caseDir, {
        forceMode: "real",
        realMode: "refresh",
        dataRootDir: workDir,
        strictToolResults: true,
      }),
      (e: unknown) => {
        assert.ok(e instanceof ReplayDivergenceError, `应为 ReplayDivergenceError，实际: ${String(e)}`);
        assert.ok(String((e as Error).message).includes("create_node"));
        return true;
      },
    );
  });

  it("非 strict 下同样分歧 → 只 warn、不抛（老行为）", async (t) => {
    if (!(await requireConfig(t))) return;
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const result = await runCase(caseDir, {
        forceMode: "real",
        realMode: "refresh",
        dataRootDir: workDir,
      });
      assert.ok(result.steps[0], "非 strict 应正常返回结果");
    } finally {
      console.warn = origWarn;
    }
    assert.ok(
      warnings.some((w) => w.includes("[replay divergence]") && w.includes("create_node")),
      `应有 divergence warn，实际 warns: ${JSON.stringify(warnings.slice(0, 3))}`,
    );
  });
});
