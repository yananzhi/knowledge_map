import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import { createAgentTools } from "../tools.js";
import { MapService } from "../../services/map-service.js";

const TEST_DIR = path.join(process.cwd(), `data-test-map-tools-answer-desc-${process.pid}-${Date.now()}`);

const REQUIRED_PHRASES: readonly (readonly [phrase: string, label: string])[] = [
  ["带答案", "适用对象：带答案的题目"],
  ["原顺序", "选择题按选项原顺序逐项说明"],
  ["单独成行", "每个选项单独成行"],
  ["全角空格", "禁止用全角空格挤在同一行"],
  ["考察知识点", "写出考察知识点"],
  ["关键步骤", "非选择题写出关键步骤/思路"],
  ["内联样式", "解析自包含（内联样式或页面已有样式）"],
  ["<details>", "允许用 details 折叠且展开后完整"],
];

/**
 * 线上问题（2026-12-21 真实 LLM 实测）：主 Agent 生成知识页时可能不激活
 * html-authoring Skill，只依赖 Skill 激活才注入的知识页解析规则会丢失。
 * 因此解析要求必须同时写在始终可见的 create_node / update_node 工具描述里
 * （工具描述不进 header_hash，不破坏回放；但需同步 canary/order hash 基线）。
 */
describe("工具描述中的答案逐项解析契约", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await new MapService(TEST_DIR).initUser("user1", [{ id: "math", label: "数学" }]);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  for (const toolName of ["create_node", "update_node"] as const) {
    it(`${toolName} 描述要求带答案题目写完整解析`, () => {
      const tools = createAgentTools("user1", TEST_DIR);
      const desc = String(tools[toolName].description ?? "");
      for (const [phrase, label] of REQUIRED_PHRASES) {
        assert.ok(
          desc.includes(phrase),
          `${toolName}.description 缺少「${label}」（${phrase}），实际片段: ${desc.slice(0, 300)}`,
        );
      }
      assert.ok(!desc.includes("data-answer-analysis"), `${toolName}.description 不得把题页隐藏解析块契约强加给知识页`);
    });
  }
});
