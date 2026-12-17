import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadRecordedResponses, saveRecordedResponses } from "./recording-model.js";

describe("background model recording persistence", () => {
  it("round-trips separate planner, sub-agent, and main-agent transcripts", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "batch-recordings-"));
    try {
      await saveRecordedResponses(directory, {
        recorded_at: new Date(0).toISOString(),
        llm_model: "test-model",
        prompt_hash: "prompt-hash",
        steps: [{
          user_message: "start a batch",
          selected_node_id: null,
          rounds: [{ response: { toolCalls: [{ toolName: "start_batch", args: { user_request: "build" } }] } }],
        }],
        background_steps: [{
          planner: [{ response: { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "page" } }] } }],
          subAgent: [{ response: { text: "page generated" } }],
          mainAgent: [{ response: { toolCalls: [{ toolName: "delete_node", args: { node_id: "old" } }] } }],
        }],
      }, null);

      const recording = await loadRecordedResponses(directory, null);
      assert.deepEqual(recording?.background_steps, [{
        planner: [{ response: { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "page" } }] } }],
        subAgent: [{ response: { text: "page generated" } }],
        mainAgent: [{ response: { toolCalls: [{ toolName: "delete_node", args: { node_id: "old" } }] } }],
      }]);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps legacy recordings readable when no background transcript exists", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "batch-recordings-legacy-"));
    try {
      await saveRecordedResponses(directory, {
        recorded_at: new Date(0).toISOString(),
        llm_model: "test-model",
        prompt_hash: "prompt-hash",
        steps: [],
      }, null);
      const recording = await loadRecordedResponses(directory, null);
      assert.equal(recording?.background_steps, undefined);
      assert.deepEqual(recording?.steps, []);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
