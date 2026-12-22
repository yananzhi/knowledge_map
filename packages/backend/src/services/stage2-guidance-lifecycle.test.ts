import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService, GuidanceStaleError } from "./map-service.js";
import { bumpNodeIncarnation, resetAllMapRuntimeStatesForTests } from "./concurrency/runtime-state.js";

const evalFile = {
  _version: 1,
  parent_node_id: "math",
  html_file: "quiz.html",
  evaluation: {
    score: 80,
    correct_ratio: "4/5",
    summary: "ok",
    question_results: [],
    weak_points: [],
    strong_points: [],
  },
  submitted_answers: {},
  taken_at: "2026-06-05T14:30:00Z",
  attempt_count: 1,
};

const prevMode = process.env.KW_CONCURRENCY_MODE;

describe("stage 2 guidance basis verification and accessory writes", () => {
  let root: string;
  let svc: MapService;

  beforeEach(async () => {
    // Accessory resurrection guard (I4) is part of the domain coordinator mode.
    process.env.KW_CONCURRENCY_MODE = "domain";
    root = await fse.mkdtemp(path.join(os.tmpdir(), "kw-stage2-guidance-"));
    resetAllMapRuntimeStatesForTests();
    svc = new MapService(root);
    await svc.initUser("u1", [{ id: "math", label: "数学" }]);
  });

  afterEach(async () => {
    if (prevMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
    else process.env.KW_CONCURRENCY_MODE = prevMode;
    resetAllMapRuntimeStatesForTests();
    await removeDirWithRetry(root);
  });

  it("quiz/wrongbook writes refuse deleted nodes and never resurrect the live directory", async () => {
    await svc.addNode("u1", "math", { id: "leaf", label: "叶子" });
    await svc.deleteNode("u1", "leaf");

    const liveDir = path.join(root, "u1", "nodes", "leaf");
    const trashNode = path.join(root, "u1", "nodes", "_trash", "leaf", "node.json");
    assert.equal(await fse.pathExists(liveDir), false);
    assert.equal(await fse.pathExists(trashNode), true);

    await assert.rejects(
      () => svc.writeQuizEvaluation("u1", "leaf", evalFile),
      /writeQuizEvaluation node "leaf" does not exist/,
    );
    await assert.rejects(
      () => svc.writeWrongbook("u1", "leaf", { _version: 1, parent_node_id: "math", entries: [] }),
      /writeWrongbook node "leaf" does not exist/,
    );
    assert.equal(await fse.pathExists(liveDir), false, "failed accessory write must not recreate nodes/leaf");
    assert.equal(await fse.pathExists(trashNode), true);
    const trash = await svc.readTrash("u1");
    assert.ok(trash.entries.some((e) => e.id === "leaf"));

    // Restore and write again: live node exists and accessory files publish atomically.
    const restored = await svc.restoreNode("u1", "leaf");
    assert.equal(restored.restored, true);
    await svc.writeQuizEvaluation("u1", "leaf", evalFile);
    await fse.writeJson(path.join(liveDir, "wrongbook.json"), {
      _version: 1,
      parent_node_id: "math",
      entries: [],
    });
    const readEval = await svc.readQuizEvaluation("u1", "leaf");
    assert.equal(readEval?.evaluation.score, 80);
  });

  it("rejects accessory writes on soft-link nodes", async () => {
    await svc.addNode("u1", "math", { id: "leaf", label: "叶子" });
    const { linkId } = await svc.addLinkNode("u1", "math", {
      label: "叶子链接",
      link_target: "leaf",
    });
    await assert.rejects(() => svc.writeQuizEvaluation("u1", linkId, evalFile), /软链接/);
  });

  it("discards guidance generated against an outdated basis and retries with fresh input", async () => {
    const calls: Array<{ status: string; label: string }> = [];
    const words1 = [{ text: "旧词", message: "旧" }];
    const words2 = [{ text: "新词", message: "新" }];
    const result = await svc.getOrGenerateGuidance("u1", "math", async (input) => {
      calls.push({ status: input.status, label: input.label });
      if (calls.length === 1) {
        // Another writer changes the basis while the LLM call is in flight.
        await svc.updateNodeStatus("u1", "math", "mastered");
        return { words: words1, isFallback: false };
      }
      return { words: words2, isFallback: false };
    });

    assert.equal(calls.length, 2, JSON.stringify(calls));
    assert.equal(calls[0]!.status, "unvisited");
    assert.equal(calls[1]!.status, "mastered");
    assert.deepEqual(result.guidance.words, words2);
    assert.equal(result.guidance.generated_for.status, "mastered");
    assert.equal(result.regenerated, true);
    const node = await svc.readNode("u1", "math");
    assert.deepEqual(node.guidance?.words, words2);
  });

  it("rejects with GUIDANCE_STALE after two consecutive basis identity changes and writes nothing", async () => {
    const mapDir = path.join(root, "u1");
    let calls = 0;
    await assert.rejects(
      () =>
        svc.getOrGenerateGuidance("u1", "math", async () => {
          calls++;
          // Identity changes without changing the visible input fields.
          bumpNodeIncarnation(mapDir, "math");
          return { words: [{ text: "词", message: "消息" }], isFallback: false };
        }),
      (err: unknown) => {
        assert.ok(err instanceof GuidanceStaleError);
        assert.equal(err.code, "GUIDANCE_STALE");
        return true;
      },
    );
    assert.equal(calls, 2);
    const node = await svc.readNode("u1", "math");
    assert.equal(node.guidance ?? null, null);
  });

  it("returns cached up-to-date guidance without calling the generator", async () => {
    let calls = 0;
    await svc.getOrGenerateGuidance("u1", "math", async () => {
      calls++;
      return { words: [{ text: "词", message: "消息" }], isFallback: false };
    });
    assert.equal(calls, 1);
    const cached = await svc.getOrGenerateGuidance("u1", "math", async () => {
      calls++;
      return { words: [{ text: "不应调用", message: "x" }], isFallback: false };
    });
    assert.equal(calls, 1);
    assert.equal(cached.regenerated, false);
    assert.equal(cached.guidance.words[0]?.text, "词");
  });
});
