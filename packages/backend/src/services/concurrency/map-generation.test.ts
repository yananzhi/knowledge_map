import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import { MapService } from "../map-service.js";
import {
  MapGenerationStaleError,
  runWithMapTurnGeneration,
} from "./map-generation.js";
import { wrapTools } from "../../agents/wrapTool.js";
import { LoopBreaker } from "../../agents/loop-breaker.js";
import { ToolCallLimiter } from "../../agents/tool-call-limiter.js";
import { ToolExecutionQueue } from "../../agents/tool-queue.js";

const TEST_DIR = path.join(process.cwd(), `data-test-map-generation-${process.pid}`);

describe("map generation guard (stage 4 old-generation write rejection)", () => {
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("rejects writes from an old generation inside withWriteLock but allows reads and new generation", async () => {
    const svc = new MapService(TEST_DIR);
    await svc.initUser("u1", [{ id: "math", label: "Math" }]);
    const oldIncarnation = svc.getMapIncarnation("u1");
    await runWithMapTurnGeneration(
      { userId: "u1", expectedMapIncarnation: oldIncarnation },
      async () => {
        const node = await svc.readNode("u1", "math");
        assert.equal(node.label, "Math");
        svc.bumpMapIncarnation("u1");
        node.label = "ShouldNotWrite";
        await assert.rejects(
          svc.withWriteLock("u1", async () => {
            await svc.writeNode("u1", node);
          }),
          (err: unknown) => err instanceof MapGenerationStaleError,
        );
      },
    );
    const afterRejected = await svc.readNode("u1", "math");
    assert.equal(afterRejected.label, "Math");

    const newIncarnation = svc.getMapIncarnation("u1");
    await runWithMapTurnGeneration(
      { userId: "u1", expectedMapIncarnation: newIncarnation },
      async () => {
        const node = await svc.readNode("u1", "math");
        node.label = "WrittenByNewGeneration";
        await svc.withWriteLock("u1", async () => {
          await svc.writeNode("u1", node);
        });
      },
    );
    assert.equal((await svc.readNode("u1", "math")).label, "WrittenByNewGeneration");
  });

  it("wrapTools rejects non-readOnly tools after generation bump and keeps readOnly tools working", async () => {
    const svc = new MapService(TEST_DIR);
    await svc.initUser("u1", [{ id: "math", label: "Math" }]);
    const expected = svc.getMapIncarnation("u1");
    let writeRuns = 0;
    let readRuns = 0;
    const wrapped = wrapTools(
      {
        writeProbe: {
          description: "write probe",
          inputSchema: {},
          execute: async () => {
            writeRuns++;
            return { success: true };
          },
        },
        readProbe: {
          description: "read probe",
          inputSchema: {},
          readOnly: true,
          execute: async () => {
            readRuns++;
            return { success: true };
          },
        },
      },
      {
        userId: "u1",
        traceId: "trace-map-generation",
        dataDir: TEST_DIR,
        sessionToolCalls: [],
        loopBreaker: new LoopBreaker(),
        toolCallLimiter: new ToolCallLimiter(),
        toolQueue: new ToolExecutionQueue(),
        enableDebugCommits: false,
        parentUserStepId: "us-1",
        mapGeneration: {
          userId: "u1",
          expectedMapIncarnation: expected,
          getCurrentIncarnation: () => svc.getMapIncarnation("u1"),
        },
      },
    );
    const okRead = await wrapped.readProbe!.execute({});
    assert.equal(okRead.success, true);
    assert.equal(readRuns, 1);

    svc.bumpMapIncarnation("u1");
    const rejected = await wrapped.writeProbe!.execute({});
    assert.equal(rejected.success, false);
    assert.equal(rejected.rejection_reason, "MAP_GENERATION_STALE");
    assert.equal(writeRuns, 0);

    const stillRead = await wrapped.readProbe!.execute({});
    assert.equal(stillRead.success, true);
    assert.equal(readRuns, 2);
  });
});
