import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { ReplayLogService } from "./replay-log-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "replay-log-service-test");

describe("ReplayLogService", () => {
  const userId = "test-replay-user";
  let service: ReplayLogService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(path.join(TEST_DIR, userId));
    service = new ReplayLogService(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("appendUserStep writes a user step", async () => {
    const step = await service.appendUserStep(userId, {
      step_type: "user",
      trace_id: "t_123",
      pre_commit_hash: "abc",
      post_commit_hash: "def",
      user_message: "hello",
      selected_node_id: null,
      llm_model: "test-model",
      timestamp: new Date().toISOString(),
      tool_call_count: 1,
      updated_nodes: ["math"],
    });

    assert.ok(step.step_id.startsWith("us_"));

    const steps = await service.readUserSteps(userId);
    assert.equal(steps.length, 1);
    assert.equal(steps[0].step_id, step.step_id);
  });

  it("appendDebugStep writes a debug step", async () => {
    const userStep = await service.appendUserStep(userId, {
      step_type: "user",
      trace_id: "t_123",
      pre_commit_hash: "abc",
      post_commit_hash: "def",
      user_message: "hello",
      selected_node_id: null,
      llm_model: "test-model",
      timestamp: new Date().toISOString(),
      tool_call_count: 1,
      updated_nodes: ["math"],
    });

    const debugStep = await service.appendDebugStep(userId, {
      step_type: "debug",
      parent_user_step_id: userStep.step_id,
      pre_commit_hash: "abc",
      post_commit_hash: "abc1",
      tool_name: "create_node",
      tool_args: { node_id: "math" },
      tool_result: "success",
      timestamp: new Date().toISOString(),
    });

    assert.ok(debugStep.step_id.startsWith("ds_"));

    const debugSteps = await service.readDebugStepsForUserStep(userId, userStep.step_id);
    assert.equal(debugSteps.length, 1);
    assert.equal(debugSteps[0].tool_name, "create_node");
  });

  it("getStepById finds step by ID", async () => {
    const step = await service.appendUserStep(userId, {
      step_type: "user",
      trace_id: "t_123",
      pre_commit_hash: "abc",
      post_commit_hash: "def",
      user_message: "hello",
      selected_node_id: null,
      llm_model: "test-model",
      timestamp: new Date().toISOString(),
      tool_call_count: 0,
      updated_nodes: [],
    });

    const found = await service.getStepById(userId, step.step_id);
    assert.ok(found);
    assert.equal(found.step_id, step.step_id);
  });

  it("getStepById returns null for non-existent step", async () => {
    const found = await service.getStepById(userId, "nonexistent");
    assert.equal(found, null);
  });

  it("findStepByCommitHash finds step by post_commit_hash", async () => {
    await service.appendUserStep(userId, {
      step_type: "user",
      trace_id: "t_123",
      pre_commit_hash: "abc",
      post_commit_hash: "def",
      user_message: "hello",
      selected_node_id: null,
      llm_model: "test-model",
      timestamp: new Date().toISOString(),
      tool_call_count: 0,
      updated_nodes: [],
    });

    const found = await service.findStepByCommitHash(userId, "def");
    assert.ok(found);
    assert.equal(found.post_commit_hash, "def");
  });

  it("getUserStepsRange returns paginated steps", async () => {
    for (let i = 0; i < 5; i++) {
      await service.appendUserStep(userId, {
        step_type: "user",
        trace_id: `t_${i}`,
        pre_commit_hash: `pre_${i}`,
        post_commit_hash: `post_${i}`,
        user_message: `msg ${i}`,
        selected_node_id: null,
        llm_model: "test-model",
        timestamp: new Date().toISOString(),
        tool_call_count: 0,
        updated_nodes: [],
      });
    }

    const page = await service.getUserStepsRange(userId, 2, 2);
    assert.equal(page.length, 2);
    assert.equal(page[0].user_message, "msg 2");
    assert.equal(page[1].user_message, "msg 3");
  });

  it("getStepsFromCommit returns steps from a given commit onward", async () => {
    for (let i = 0; i < 4; i++) {
      await service.appendUserStep(userId, {
        step_type: "user",
        trace_id: `t_${i}`,
        pre_commit_hash: `pre_${i}`,
        post_commit_hash: `post_${i}`,
        user_message: `msg ${i}`,
        selected_node_id: null,
        llm_model: "test-model",
        timestamp: new Date().toISOString(),
        tool_call_count: 0,
        updated_nodes: [],
      });
    }

    const steps = await service.getStepsFromCommit(userId, "pre_2");
    assert.equal(steps.length, 2);
    assert.equal(steps[0].pre_commit_hash, "pre_2");
    assert.equal(steps[1].pre_commit_hash, "pre_3");
  });

  it("readAllSteps returns empty array when no log file exists", async () => {
    const steps = await service.readAllSteps("nonexistent-user");
    assert.deepEqual(steps, []);
  });
});
