import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import { removeDirWithRetry } from "../../_test-utils.js";
import { NoteStore, NoteStoreError, type StoredNoteOperation } from "./note-store.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "note-store-pending-operations");
const USER_ID = "store-user";
const MAP_ID = "store-map";
const NODE_ID = "note-one";
const NOTE_UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";

const scope = { userId: USER_ID, mapId: MAP_ID };

function operation(requestId: string, status: StoredNoteOperation["status"]): StoredNoteOperation {
  return {
    requestId,
    payloadHash: "a".repeat(64),
    kind: "save",
    status,
    target: { userId: USER_ID, mapId: MAP_ID, nodeId: NODE_ID, noteUid: NOTE_UID },
    createdAt: new Date().toISOString(),
  };
}

describe("NoteStore.hasPendingOperations", () => {
  let store: NoteStore;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    store = new NoteStore(TEST_DIR, MAP_ID, scope);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("reports no pending operations when the operations directory does not exist", async () => {
    assert.equal(await store.hasPendingOperations(), false);
  });

  it("tracks pending records across writes and removals despite the mtime memo", async () => {
    const appliedId = randomUUID();
    await store.writeOperation(operation(appliedId, "applied"));
    assert.equal(await store.hasPendingOperations(), false);

    const pendingId = randomUUID();
    await store.writeOperation(operation(pendingId, "pending"));
    assert.equal(await store.hasPendingOperations(), true);
    assert.equal(await store.hasPendingOperations(), true, "second read is served from the memo");

    await store.removeOperation(pendingId);
    assert.equal(await store.hasPendingOperations(), false);

    await store.removeOperation(appliedId);
    assert.equal(await store.hasPendingOperations(), false);
  });

  it("matches listOperations corruption semantics for invalid request ids and records", async () => {
    const operationsDir = path.join(TEST_DIR, MAP_ID, ".kw-notes", "operations");
    await fse.ensureDir(operationsDir);
    await fse.writeFile(path.join(operationsDir, "not-a-uuid.json"), "{}", "utf8");
    await assert.rejects(store.hasPendingOperations(), (error: unknown) => (
      error instanceof NoteStoreError && error.kind === "corrupt"
    ));

    await fse.remove(path.join(operationsDir, "not-a-uuid.json"));
    await fse.writeFile(path.join(operationsDir, `${randomUUID()}.json`), "{ not json", "utf8");
    await assert.rejects(store.hasPendingOperations(), (error: unknown) => (
      error instanceof NoteStoreError && error.kind === "corrupt"
    ));

    await removeDirWithRetry(operationsDir);
    assert.equal(await store.hasPendingOperations(), false);
  });
});