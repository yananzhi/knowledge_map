import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseIni, loadGuardConfig, jsSectionToCamel } from "./guard-config.js";
import type { GuardConfig } from "./guard-config.js";

describe("guard-config", () => {
  describe("parseIni", () => {
    it("parses a simple INI file with sections and key-value pairs", () => {
      const text = `
[node_limits]
create_node_limit = 30
max_node_count = 500

[agent_flow]
max_steps = 30
`;
      const result = parseIni(text);
      assert.deepEqual(result, {
        node_limits: { create_node_limit: "30", max_node_count: "500" },
        agent_flow: { max_steps: "30" },
      });
    });

    it("skips comment lines (# and ;)", () => {
      const text = `
# This is a comment
[node_limits]
; Another comment
create_node_limit = 30
`;
      const result = parseIni(text);
      assert.deepEqual(result, {
        node_limits: { create_node_limit: "30" },
      });
    });

    it("skips blank lines", () => {
      const text = `

[node_limits]

create_node_limit = 30

`;
      const result = parseIni(text);
      assert.deepEqual(result, {
        node_limits: { create_node_limit: "30" },
      });
    });

    it("handles values with spaces around = sign", () => {
      const text = `
[node_limits]
max_node_count  =  500
`;
      const result = parseIni(text);
      assert.deepEqual(result, {
        node_limits: { max_node_count: "500" },
      });
    });

    it("returns empty object for empty input", () => {
      assert.deepEqual(parseIni(""), {});
      assert.deepEqual(parseIni("# only comments\n"), {});
    });

    it("handles keys outside a section (no section header)", () => {
      const text = `orphan_key = 10\n[node_limits]\ncreate_node_limit = 30`;
      const result = parseIni(text);
      // orphan_key has no section → not captured
      assert.deepEqual(result, {
        node_limits: { create_node_limit: "30" },
      });
    });
  });

  describe("jsSectionToCamel", () => {
    it("converts snake_case section names to camelCase", () => {
      assert.equal(jsSectionToCamel("node_limits"), "nodeLimits");
      assert.equal(jsSectionToCamel("operation_limits"), "operationLimits");
      assert.equal(jsSectionToCamel("agent_flow"), "agentFlow");
      assert.equal(jsSectionToCamel("loop_breaker"), "loopBreaker");
      assert.equal(jsSectionToCamel("context"), "context");
      assert.equal(jsSectionToCamel("timeouts"), "timeouts");
    });
  });

  describe("loadGuardConfig", () => {
    it("returns defaults when config file is not found", () => {
      // loadGuardConfig reads from filesystem; in test environment the
      // guard.config.ini is in packages/backend/ so it will be found.
      // We can't easily test "not found" without mocking fs, so we verify
      // that the loaded config matches the expected default structure.
      const config = loadGuardConfig();
      // 2026-11-04 部署上限：仓库内 guard.config.ini 上调（线上部署用），断言随配置同步。
      assert.equal(config.nodeLimits.createNodeLimit, 500);
      assert.equal(config.nodeLimits.maxNodeCount, 5000);
      assert.equal(config.nodeLimits.maxPageCount, 5000);
      assert.equal(config.nodeLimits.maxTagsPerNode, 50);
      assert.equal(config.nodeLimits.maxNestingDepth, 50);
      assert.equal(config.operationLimits.maxMergeNodes, 30);
      assert.equal(config.operationLimits.maxIntermediateChildren, 100);
      assert.equal(config.agentFlow.maxSteps, 30);
      assert.equal(config.agentFlow.maxToolCalls, 50);
      // 2026-08 长程任务重试预算：仓库内 guard.config.ini 已明确调至 200
      // （见提交 1ca7f636 的 commit message），断言随配置同步，勿按注释里的“默认值 5”改回。
      assert.equal(config.agentFlow.llmRetryMaxAttempts, 200);
      assert.equal(config.agentFlow.defaultTimeoutSeconds, 300);
      assert.equal(config.loopBreaker.maxConsecutiveSameTool, 30);
      assert.equal(config.loopBreaker.maxIdenticalCalls, 2);
      assert.equal(config.context.warningThreshold, 50);
      assert.equal(config.context.truncateThreshold, 80);
      assert.equal(config.context.keepCount, 60);
      assert.equal(config.timeouts.guidanceTimeoutMs, 60_000);
      assert.equal(config.timeouts.validationTimeoutMs, 30_000);
      assert.equal(config.timeouts.relevanceCheckMaxOutputTokens, 500);
    });

    it("returns typed GuardConfig object with all sections", () => {
      const config: GuardConfig = loadGuardConfig();
      assert.ok(config.nodeLimits);
      assert.ok(config.operationLimits);
      assert.ok(config.agentFlow);
      assert.ok(config.loopBreaker);
      assert.ok(config.context);
      assert.ok(config.timeouts);
    });

    it("merges INI values over defaults when file is present", () => {
      // In test environment, guard.config.ini exists with default values,
      // so the loaded config should match defaults.
      // This test ensures the merge path works correctly.
      const config = loadGuardConfig();
      // All values should match the INI file contents (= 仓库内配置值)
      assert.equal(config.nodeLimits.createNodeLimit, 500);
      assert.equal(config.agentFlow.maxToolCalls, 50);
    });
  });
});
