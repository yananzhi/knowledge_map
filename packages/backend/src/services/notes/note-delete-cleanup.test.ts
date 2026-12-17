import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import fse from "fs-extra";
import { removeDirWithRetry } from "../../_test-utils.js";
import { MapService } from "../map-service.js";
import { cleanupNoteRuntimeForDeletedNodes } from "./note-delete-cleanup.js";

const TEST_DIR = path.join(process.cwd(), "data-test-note-delete-cleanup");

describe("note delete runtime cleanup", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("removes only deleted-node staging, proposals, operations, transactions, and scheduler entries", async () => {
    const mapDir = path.join(TEST_DIR, "map");
    const runtime = path.join(mapDir, ".kw-notes");
    const proposalA = randomUUID();
    const proposalParentA = randomUUID();
    const proposalB = randomUUID();
    const operationA = randomUUID();
    const operationB = randomUUID();
    const transactionA = randomUUID();
    const transactionB = randomUUID();

    await fse.outputFile(path.join(runtime, "staging", "node-a", "uid", "upload.bin"), "a");
    await fse.outputFile(path.join(runtime, "staging", "node-b", "uid", "upload.bin"), "b");
    await fse.outputJson(path.join(runtime, "proposals", `${proposalA}.json`), {
      proposalId: proposalA,
      status: "pending",
      target: { nodeId: "node-a" },
    });
    await fse.outputJson(path.join(runtime, "proposals", `${proposalParentA}.json`), {
      proposalId: proposalParentA,
      status: "ready",
      parentId: "node-a",
    });
    await fse.outputJson(path.join(runtime, "proposals", `${proposalB}.json`), {
      proposalId: proposalB,
      status: "pending",
      target: { nodeId: "node-b" },
    });
    await fse.outputJson(path.join(runtime, "operations", `${operationA}.json`), {
      requestId: operationA,
      status: "pending",
      target: { nodeId: "node-a" },
    });
    await fse.outputJson(path.join(runtime, "operations", `${operationB}.json`), {
      requestId: operationB,
      status: "pending",
      target: { nodeId: "node-b" },
    });
    await fse.outputJson(path.join(runtime, "transactions", transactionA, "record.json"), {
      requestId: transactionA,
      target: { nodeId: "node-a" },
    });
    await fse.outputJson(path.join(runtime, "transactions", transactionB, "record.json"), {
      requestId: transactionB,
      target: { nodeId: "node-b" },
    });
    await fse.outputJson(path.join(runtime, "history-state", "scheduler.json"), {
      lastTimedCommitAt: null,
      pending: [
        {
          nodeId: "node-a",
          noteUid: "00000000-0000-4000-8000-0000000000a1",
          markdownSha256: "a".repeat(64),
          firstDirtyAt: "2026-12-16T00:00:00.000Z",
          lastEditedAt: "2026-12-16T00:00:00.000Z",
        },
        {
          nodeId: "node-b",
          noteUid: "00000000-0000-4000-8000-0000000000b2",
          markdownSha256: "b".repeat(64),
          firstDirtyAt: "2026-12-16T00:00:00.000Z",
          lastEditedAt: "2026-12-16T00:00:00.000Z",
        },
      ],
    });

    const result = await cleanupNoteRuntimeForDeletedNodes(mapDir, ["node-a"]);

    assert.equal(result.stagingRemoved, 1);
    assert.equal(result.proposalsRemoved, 2);
    assert.equal(result.operationsRemoved, 1);
    assert.equal(result.transactionsRemoved, 1);
    assert.equal(result.schedulerEntriesRemoved, 1);
    assert.equal(await fse.pathExists(path.join(runtime, "staging", "node-a")), false);
    assert.equal(await fse.pathExists(path.join(runtime, "staging", "node-b")), true);
    assert.equal(await fse.pathExists(path.join(runtime, "proposals", `${proposalA}.json`)), false);
    assert.equal(await fse.pathExists(path.join(runtime, "proposals", `${proposalParentA}.json`)), false);
    assert.equal(await fse.pathExists(path.join(runtime, "proposals", `${proposalB}.json`)), true);
    assert.equal(await fse.pathExists(path.join(runtime, "operations", `${operationA}.json`)), false);
    assert.equal(await fse.pathExists(path.join(runtime, "operations", `${operationB}.json`)), true);
    assert.equal(await fse.pathExists(path.join(runtime, "transactions", transactionA)), false);
    assert.equal(await fse.pathExists(path.join(runtime, "transactions", transactionB)), true);
    const scheduler = await fse.readJson(path.join(runtime, "history-state", "scheduler.json")) as {
      pending: Array<{ nodeId: string }>;
    };
    assert.deepEqual(scheduler.pending.map((entry) => entry.nodeId), ["node-b"]);
  });

  it("MapService single-node deletion cleans note runtime state and keeps other nodes", async () => {
    const service = new MapService(TEST_DIR);
    await service.initUser("owner", [{ id: "math", label: "Math" }]);
    await service.addNoteNode("owner", "math", {
      id: "area-notes",
      label: "Area notes",
      node_type: "page:note",
      note_uid: randomUUID(),
    });
    await service.addNoteNode("owner", "math", {
      id: "other-note",
      label: "Other note",
      node_type: "page:note",
      note_uid: randomUUID(),
    });
    const runtime = path.join(TEST_DIR, "owner", ".kw-notes");
    const proposal = randomUUID();
    const otherProposal = randomUUID();
    await fse.outputFile(path.join(runtime, "staging", "area-notes", "uid", "upload.bin"), "x");
    await fse.outputJson(path.join(runtime, "proposals", `${proposal}.json`), {
      proposalId: proposal,
      status: "pending",
      target: { nodeId: "area-notes" },
    });
    await fse.outputJson(path.join(runtime, "proposals", `${otherProposal}.json`), {
      proposalId: otherProposal,
      status: "pending",
      target: { nodeId: "other-note" },
    });
    await fse.outputJson(path.join(runtime, "history-state", "scheduler.json"), {
      lastTimedCommitAt: null,
      pending: [
        {
          nodeId: "area-notes",
          noteUid: "00000000-0000-4000-8000-0000000000c3",
          markdownSha256: "a".repeat(64),
          firstDirtyAt: "2026-12-16T00:00:00.000Z",
          lastEditedAt: "2026-12-16T00:00:00.000Z",
        },
        {
          nodeId: "other-note",
          noteUid: "00000000-0000-4000-8000-0000000000d4",
          markdownSha256: "b".repeat(64),
          firstDirtyAt: "2026-12-16T00:00:00.000Z",
          lastEditedAt: "2026-12-16T00:00:00.000Z",
        },
      ],
    });

    await service.deleteNode("owner", "area-notes");

    assert.equal(await fse.pathExists(path.join(TEST_DIR, "owner", "nodes", "_trash", "area-notes")), true);
    assert.equal(await fse.pathExists(path.join(runtime, "staging", "area-notes")), false);
    assert.equal(await fse.pathExists(path.join(runtime, "proposals", `${proposal}.json`)), false);
    assert.equal(await fse.pathExists(path.join(runtime, "proposals", `${otherProposal}.json`)), true);
    const scheduler = await fse.readJson(path.join(runtime, "history-state", "scheduler.json")) as {
      pending: Array<{ nodeId: string }>;
    };
    assert.deepEqual(scheduler.pending.map((entry) => entry.nodeId), ["other-note"]);
  });
});
