import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  getThinkingCapability,
  getThinkingLevels,
  isThinkingLevelAllowed,
  normalizeThinkingModelKey,
  THINKING_EFFORT_LEVELS,
} from "./thinking.js";

describe("thinking catalog", () => {
  it("deepseek-v4.1-flash: 有 off 有 xhigh（无 max：SDK chat 上限 xhigh，max 客户端抛错）", () => {
    const cap = getThinkingCapability("deepseek-v4.1-flash");
    assert.ok(cap);
    assert.deepEqual([...cap.levels], ["off", "minimal", "low", "medium", "high", "xhigh"]);
    assert.equal(cap.defaultLevel, "low");
    assert.equal(cap.offWire, "none");
    assert.equal(cap.requiresResponses, undefined);
  });

  it("muse-spark-1.3-contributor: 无 off 有 max，缺席默认 omit，要求 responses", () => {
    const cap = getThinkingCapability("muse-spark-1.3-contributor");
    assert.ok(cap);
    assert.deepEqual([...cap.levels], ["minimal", "low", "medium", "high", "max"]);
    assert.equal(cap.defaultLevel, "omit");
    assert.equal(cap.requiresResponses, true);
  });

  it("P0-1: deepseek-v4-pro 与 flash 同形（默认 low，off→none）", () => {
    const cap = getThinkingCapability("deepseek-v4-pro");
    assert.ok(cap);
    assert.deepEqual([...cap.levels], ["off", "minimal", "low", "medium", "high", "xhigh"]);
    assert.equal(cap.defaultLevel, "low");
    assert.equal(cap.offWire, "none");
    assert.equal(cap.requiresResponses, undefined);
    // 网关前缀写法命中同一条目
    assert.deepEqual(getThinkingCapability("deepseek/deepseek-v4-pro"), cap);
  });

  it("P0-1: gpt-6-luna / gpt-5.6-luna（默认 omit，off→none，无 max）", () => {
    for (const m of ["gpt-6-luna", "gpt-5.6-luna", "gpt-6.2-sol", "gpt-6.2-astra"]) {
      const cap = getThinkingCapability(m);
      assert.ok(cap, m);
      assert.deepEqual([...cap.levels], ["off", "minimal", "low", "medium", "high", "xhigh"]);
      assert.equal(cap.defaultLevel, "omit");
      assert.equal(cap.offWire, "none");
    }
    assert.equal(isThinkingLevelAllowed("gpt-6-luna", "max"), false);
    assert.equal(isThinkingLevelAllowed("gpt-6-luna", "off"), true);
  });

  it("未知模型返回 undefined", () => {
    assert.equal(getThinkingCapability("deepseek-chat"), undefined);
    assert.equal(getThinkingCapability(""), undefined);
    assert.equal(getThinkingCapability("DeepSeek-V4.1-Flash"), undefined);
  });

  it("网关前缀归一化：deepseek/ 与 meta/ 前缀命中同一条目", () => {
    assert.equal(normalizeThinkingModelKey("deepseek/deepseek-v4.1-flash"), "deepseek-v4.1-flash");
    assert.equal(normalizeThinkingModelKey("meta/muse-spark-1.3-contributor"), "muse-spark-1.3-contributor");
    assert.equal(normalizeThinkingModelKey("deepseek-v4.1-flash"), "deepseek-v4.1-flash");
    assert.equal(normalizeThinkingModelKey("  deepseek-v4.1-flash  "), "deepseek-v4.1-flash");
    const prefixed = getThinkingCapability("deepseek/deepseek-v4.1-flash");
    assert.ok(prefixed);
    assert.deepEqual([...prefixed.levels], ["off", "minimal", "low", "medium", "high", "xhigh"]);
    assert.ok(getThinkingCapability("meta/muse-spark-1.3-contributor"));
    assert.equal(isThinkingLevelAllowed("deepseek/deepseek-v4.1-flash", "off"), true);
    assert.equal(isThinkingLevelAllowed("meta/muse-spark-1.3-contributor", "off"), false);
  });

  it("归一化边界：大小写仍敏感，末尾斜杠命中失败", () => {
    assert.equal(getThinkingCapability("deepseek/DeepSeek-V4.1-Flash"), undefined);
    assert.equal(getThinkingCapability("deepseek/"), undefined);
    assert.equal(normalizeThinkingModelKey("deepseek/"), "");
  });

  it("isThinkingLevelAllowed 按模型过滤", () => {
    assert.equal(isThinkingLevelAllowed("deepseek-v4.1-flash", "off"), true);
    assert.equal(isThinkingLevelAllowed("deepseek-v4.1-flash", "max"), false);
    assert.equal(isThinkingLevelAllowed("deepseek-v4.1-flash", "xhigh"), true);
    assert.equal(isThinkingLevelAllowed("muse-spark-1.3-contributor", "off"), false);
    assert.equal(isThinkingLevelAllowed("muse-spark-1.3-contributor", "max"), true);
    assert.equal(isThinkingLevelAllowed("muse-spark-1.3-contributor", "xhigh"), false);
    assert.equal(isThinkingLevelAllowed("deepseek-chat", "low"), false);
  });

  it("按协议拆档：GPT responses 含 max，chat 不含；缺席协议按 chat", () => {
    assert.deepEqual([...getThinkingLevels("gpt-6.2-sol", "openai-responses")],
      ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual([...getThinkingLevels("gpt-6.2-sol", "openai")],
      ["off", "minimal", "low", "medium", "high", "xhigh"]);
    assert.deepEqual([...getThinkingLevels("gpt-6.2-sol")],
      ["off", "minimal", "low", "medium", "high", "xhigh"]);
    assert.equal(isThinkingLevelAllowed("gpt-6.2-sol", "max", "openai-responses"), true);
    assert.equal(isThinkingLevelAllowed("gpt-6.2-sol", "max", "openai"), false);
    assert.equal(isThinkingLevelAllowed("gpt-6.2-sol", "max"), false);
    // deepseek 无 responsesLevels → responses 沿用 chat 档
    assert.deepEqual([...getThinkingLevels("deepseek-v4.1-flash", "openai-responses")],
      ["off", "minimal", "low", "medium", "high", "xhigh"]);
    // 未知模型 → 空
    assert.deepEqual([...getThinkingLevels("deepseek-chat", "openai-responses")], []);
  });

  it("全集含 7 档（schema 稳定、catalog 收敛）", () => {
    assert.deepEqual([...THINKING_EFFORT_LEVELS], [
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });
});
