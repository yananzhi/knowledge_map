import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import { resetAllMapRuntimeStatesForTests, getMapRevision } from "./concurrency/runtime-state.js";
import { runFileTransaction } from "./concurrency/journal.js";
import { MapBusyError } from "./concurrency/errors.js";
import { resolveInternalPaths } from "./concurrency/internal-paths.js";
import { recoverConcurrencyState } from "./concurrency/recovery.js";

const prevMode = process.env.KW_CONCURRENCY_MODE;

describe("stage 2 T12 cancellation before commit", () => {
  let root: string;
  let svc: MapService;

  beforeEach(async () => {
    process.env.KW_CONCURRENCY_MODE = "domain";
    root = await fse.mkdtemp(path.join(os.tmpdir(), "kw-stage2-cancel-"));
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

  it("aborting a queued revisioned write rejects with AbortError and performs zero business writes", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const lockEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const holder = svc.withRevisionedWrite("u1", { holderId: "holder" }, async () => {
      entered();
      await hold;
    });
    await lockEntered;

    const controller = new AbortController();
    let callbackRan = false;
    const queued = svc.withRevisionedWrite(
      "u1",
      { holderId: "cancelled", signal: controller.signal },
      async () => {
        callbackRan = true;
        await svc.addNode("u1", "math", { id: "cancel-node", label: "不应创建" });
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    controller.abort();
    await assert.rejects(
      queued,
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    release();
    await holder;

    assert.equal(callbackRan, false);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "cancel-node")), false);
    assert.equal(svc.getRevision("u1"), 1);
  });

  async function internalEntries(): Promise<{ journals: string[]; stagings: string[] }> {
    const paths = resolveInternalPaths(root);
    return {
      journals: (await fse.pathExists(paths.journalRoot)) ? await fse.readdir(paths.journalRoot) : [],
      stagings: (await fse.pathExists(paths.stagingRoot)) ? await fse.readdir(paths.stagingRoot) : [],
    };
  }

  it("aborting before DECIDED rejects with zero business writes and cleans staging/journal", async () => {
    const mapDir = path.join(root, "u1");
    const target = path.join(mapDir, "nodes", "cancel-tx", "node.json");
    const controller = new AbortController();
    const beforeRev = getMapRevision(mapDir);
    await assert.rejects(
      runFileTransaction({
        dataDir: root,
        mapDirs: [mapDir],
        signal: controller.signal,
        label: "cancel-before-decide",
        hooks: {
          beforeDecide: () => {
            controller.abort();
          },
        },
        prepare: async (builder) => {
          await builder.write(target, `${JSON.stringify({ id: "cancel-tx" })}\n`);
        },
      }),
      (err: unknown) => err instanceof MapBusyError,
    );
    assert.equal(await fse.pathExists(target), false);
    assert.equal(getMapRevision(mapDir), beforeRev);
    assert.deepEqual(await internalEntries(), { journals: [], stagings: [] });
  });

  it("aborting after DECIDED still commits all steps and bumps revision", async () => {
    const mapDir = path.join(root, "u1");
    const target = path.join(mapDir, "nodes", "decided-tx", "node.json");
    const controller = new AbortController();
    const beforeRev = getMapRevision(mapDir);
    const result = await runFileTransaction({
      dataDir: root,
      mapDirs: [mapDir],
      signal: controller.signal,
      label: "abort-after-decide",
      hooks: {
        afterDecide: () => {
          controller.abort();
        },
      },
      prepare: async (builder) => {
        await builder.write(target, `${JSON.stringify({ id: "decided-tx" })}\n`);
      },
    });
    assert.equal(result.committed, true);
    assert.equal(await fse.readFile(target, "utf-8"), `${JSON.stringify({ id: "decided-tx" })}\n`);
    assert.ok(getMapRevision(mapDir) > beforeRev);
    assert.deepEqual(await internalEntries(), { journals: [], stagings: [] });
  });

  it("forced stop after steps but before DONE leaves DECIDED journal and recovery rolls it forward", async () => {
    const mapDir = path.join(root, "u1");
    const target = path.join(mapDir, "nodes", "recover-tx", "node.json");
    const beforeRev = getMapRevision(mapDir);
    await assert.rejects(
      runFileTransaction({
        dataDir: root,
        mapDirs: [mapDir],
        label: "force-stop-after-steps",
        hooks: {
          afterAllSteps: () => {
            throw new Error("forced stop after steps");
          },
        },
        prepare: async (builder) => {
          await builder.write(target, `${JSON.stringify({ id: "recover-tx" })}\n`);
        },
      }),
      /forced stop after steps/,
    );
    assert.equal(await fse.pathExists(target), true, "decided steps stay applied on disk");
    const beforeRecovery = await internalEntries();
    assert.equal(beforeRecovery.journals.length, 1, "decided journal must remain for recovery");
    await recoverConcurrencyState(root);
    assert.equal(await fse.pathExists(target), true);
    assert.deepEqual(await internalEntries(), { journals: [], stagings: [] });
    assert.ok(getMapRevision(mapDir) > beforeRev, "recovery publishes the committed revision");
  });
});
