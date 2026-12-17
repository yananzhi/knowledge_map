import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { SubAgentSpec, SubAgentRunInput, SubAgentRunResult } from "./types.js";
import {
  registerSubAgent,
  getSubAgentSpec,
  listRegisteredSubAgentTypes,
  runSubAgent,
} from "./registry.js";

/**
 * S1 注册表空壳测试：验证注册/查找/未注册报错/已注册未实现报错。
 * 不实际跑子 agent 循环（S2 才实现）。用一个临时的 "explore" stub spec
 * 验证注册表机制——不进生产代码路径，S3 收编真实 explore 时会覆盖。
 */

// stub spec：所有字段给最简实现，只为满足类型 + 验证注册表
const stubSpec: SubAgentSpec = {
  type: "explore",
  buildSystemPrompt: () => "stub prompt",
  buildTools: () => ({}),
  maxSteps: 3,
  allowNesting: false,
  thinkingMode: "disabled",
  readOnly: true,
};

// stub input：model 用假实例（registry 只查 type，不实际调 model）
const stubInput = (type: string): SubAgentRunInput => ({
  taskId: "task-1",
  type: type as SubAgentRunInput["type"],
  description: "stub task",
  inputs: {},
  ctx: { userId: "user1", dataDir: "/tmp" },
  model: {} as unknown as LanguageModelV3,
});

describe("SubAgent registry (S1 shell)", () => {
  // 注：registry 是模块内 Map，无 clear API，无法跨用例清空。
  // 用例不依赖"注册表为空"的前置——都用 stubSpec（type=explore）或断言
  // 未注册类型（page-gen/animation-gen 在 S1 不注册），避免跨用例污染。

  describe("registerSubAgent + getSubAgentSpec", () => {
    it("registers and retrieves a spec by type", () => {
      registerSubAgent(stubSpec);
      const got = getSubAgentSpec("explore");
      assert.equal(got, stubSpec);
    });

    it("returns undefined for unregistered type", () => {
      // page-gen 在 S1 未注册（S7 才收编）
      const got = getSubAgentSpec("page-gen");
      assert.equal(got, undefined);
    });

    it("listRegisteredSubAgentTypes includes registered type", () => {
      registerSubAgent(stubSpec);
      const types = listRegisteredSubAgentTypes();
      assert.ok(types.includes("explore"));
    });
  });

  describe("runSubAgent (registry wiring)", () => {
    it("throws 'not registered' for unregistered type", async () => {
      await assert.rejects(
        () => runSubAgent(stubInput("animation-gen")),
        (err: Error) => /not registered/.test(err.message),
      );
    });

    // 注：已注册类型会调 runSubAgentLoop（S2 实现，跑真实 streamText 循环），
    // 它的行为由 runner.test.ts 用 stub LLM 覆盖。registry.test.ts 只验注册表机制。
  });

  describe("types compile-time check", () => {
    it("SubAgentRunResult type is constructable", () => {
      // 验证类型可被外部消费（编译通过即说明类型契约成立）
      const result: SubAgentRunResult = {
        status: "completed",
        report: "done",
        artifacts: { updatedNodeIds: ["node-1"], files: ["page.html"] },
        metrics: { steps: 3, durationMs: 100, tokens: { inputTokens: 10, outputTokens: 5 } },
      };
      assert.equal(result.status, "completed");
      assert.equal(result.metrics.steps, 3);
    });
  });
});
