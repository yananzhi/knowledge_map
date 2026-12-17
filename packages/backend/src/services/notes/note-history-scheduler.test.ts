import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { removeDirWithRetry } from "../../_test-utils.js";
import {
  calculateNoteHistoryDueAt,
  NoteHistoryScheduler,
  type NoteHistorySchedulerClock,
} from "./note-history-scheduler.js";

const TEST_DIR = path.join(process.cwd(), "data-test-note-history-scheduler-isolated");
const FIRST_UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
const SECOND_UID = "5b93273a-3508-48e3-964b-c3d29202b1e6";

function createFakeClock(initial: string): {
  readonly clock: NoteHistorySchedulerClock;
  readonly advance: (milliseconds: number) => void;
  readonly nextDelay: () => number | null;
} {
  let currentTime = Date.parse(initial);
  const callbacks = new Map<ReturnType<typeof setTimeout>, { readonly callback: () => void; readonly dueAt: number }>();
  const clock: NoteHistorySchedulerClock = {
    now: () => new Date(currentTime),
    schedule: (callback, delayMs) => {
      const handle = setTimeout(() => undefined, 0);
      clearTimeout(handle);
      callbacks.set(handle, { callback, dueAt: currentTime + delayMs });
      return handle;
    },
    cancel: (handle) => { callbacks.delete(handle); },
  };
  return {
    clock,
    advance(milliseconds) {
      currentTime += milliseconds;
      const due = [...callbacks.entries()].filter(([, entry]) => entry.dueAt <= currentTime);
      for (const [handle, entry] of due) {
        callbacks.delete(handle);
        entry.callback();
      }
    },
    nextDelay() {
      const next = [...callbacks.values()].sort((left, right) => left.dueAt - right.dueAt)[0];
      return next ? next.dueAt - currentTime : null;
    },
  };
}

void describe("note history scheduling", () => {
  afterEach(async () => {
    NoteHistoryScheduler.stopAll();
    await removeDirWithRetry(TEST_DIR);
  });

  void it("G16 caps continuous edits at ten minutes and enforces a five-minute commit gap", () => {
    const pending = [{
      firstDirtyAt: "2026-12-15T00:00:00.000Z",
      lastEditedAt: "2026-12-15T00:30:00.000Z",
    }];
    assert.equal(
      calculateNoteHistoryDueAt(pending, null)?.toISOString(),
      "2026-12-15T00:10:00.000Z",
    );
    assert.equal(
      calculateNoteHistoryDueAt(pending, "2026-12-15T00:08:00.000Z")?.toISOString(),
      "2026-12-15T00:13:00.000Z",
    );
    assert.equal(calculateNoteHistoryDueAt([], null), null);
  });

  void it("G16 shares one map timer across notes and retains each first dirty time", async () => {
    const fake = createFakeClock("2026-12-15T00:00:00.000Z");
    const scheduler = new NoteHistoryScheduler({
      mapDir: path.join(TEST_DIR, "map-a"),
      clock: fake.clock,
      onDue: async () => ({ completed: [], commitAt: null }),
    });
    await scheduler.recordChange({ nodeId: "note-one", noteUid: FIRST_UID, markdown: "first" });
    assert.equal(fake.nextDelay(), 2 * 60 * 1000);

    fake.advance(60 * 1000);
    await scheduler.recordChange({ nodeId: "note-one", noteUid: FIRST_UID, markdown: "second" });
    await scheduler.recordChange({ nodeId: "note-two", noteUid: SECOND_UID, markdown: "third" });
    const state = await scheduler.getState();
    assert.equal(state.pending.length, 2);
    assert.equal(state.pending.find((entry) => entry.noteUid === FIRST_UID)?.firstDirtyAt, "2026-12-15T00:00:00.000Z");
    assert.equal(state.pending.find((entry) => entry.noteUid === FIRST_UID)?.lastEditedAt, "2026-12-15T00:01:00.000Z");
    assert.equal(fake.nextDelay(), 2 * 60 * 1000);
  });

  void it("G16 persists scheduler state and isolates separate map directories", async () => {
    const mapA = path.join(TEST_DIR, "map-a");
    const mapB = path.join(TEST_DIR, "map-b");
    const first = new NoteHistoryScheduler({ mapDir: mapA, onDue: async () => ({ completed: [], commitAt: null }) });
    const second = new NoteHistoryScheduler({ mapDir: mapB, onDue: async () => ({ completed: [], commitAt: null }) });
    await first.recordChange({ nodeId: "note-one", noteUid: FIRST_UID, markdown: "saved draft" });
    await second.recordChange({ nodeId: "note-two", noteUid: SECOND_UID, markdown: "other map" });

    const restored = new NoteHistoryScheduler({ mapDir: mapA, onDue: async () => ({ completed: [], commitAt: null }) });
    assert.equal((await restored.getState()).pending[0]?.noteUid, FIRST_UID);
    assert.equal((await second.getState()).pending[0]?.noteUid, SECOND_UID);
  });

  void it("removes deleted-node pending entries and cancels their timers", async () => {
    const mapDir = path.join(TEST_DIR, "map-remove");
    const fake = createFakeClock("2026-12-15T00:00:00.000Z");
    const scheduler = NoteHistoryScheduler.forMap({
      mapDir,
      clock: fake.clock,
      onDue: async () => ({ completed: [], commitAt: null }),
    });
    await scheduler.recordChange({ nodeId: "note-one", noteUid: FIRST_UID, markdown: "one" });
    await scheduler.recordChange({ nodeId: "note-two", noteUid: SECOND_UID, markdown: "two" });
    assert.equal(fake.nextDelay(), 2 * 60 * 1000);

    assert.equal(await NoteHistoryScheduler.removeNodes(mapDir, ["note-one"]), 1);
    const remaining = await scheduler.getState();
    assert.deepEqual(remaining.pending.map((entry) => entry.nodeId), ["note-two"]);
    assert.equal(fake.nextDelay(), 2 * 60 * 1000);

    assert.equal(await NoteHistoryScheduler.removeNodes(mapDir, ["note-two"]), 1);
    assert.equal((await scheduler.getState()).pending.length, 0);
    assert.equal(fake.nextDelay(), null);
  });

  void it("filters persisted scheduler state when no in-memory instance exists", async () => {
    const mapDir = path.join(TEST_DIR, "map-persisted");
    const statePath = path.join(mapDir, ".kw-notes", "history-state", "scheduler.json");
    await fse.outputJson(statePath, {
      lastTimedCommitAt: null,
      pending: [
        {
          nodeId: "note-one",
          noteUid: FIRST_UID,
          markdownSha256: "a".repeat(64),
          firstDirtyAt: "2026-12-15T00:00:00.000Z",
          lastEditedAt: "2026-12-15T00:00:00.000Z",
        },
        {
          nodeId: "note-two",
          noteUid: SECOND_UID,
          markdownSha256: "b".repeat(64),
          firstDirtyAt: "2026-12-15T00:00:00.000Z",
          lastEditedAt: "2026-12-15T00:00:00.000Z",
        },
      ],
    });
    assert.equal(await NoteHistoryScheduler.removeNodes(mapDir, ["note-one"]), 1);
    const state = await fse.readJson(statePath) as { pending: Array<{ nodeId: string }> };
    assert.deepEqual(state.pending.map((entry) => entry.nodeId), ["note-two"]);
  });

  void it("normalizes legacy offset timestamps in persisted scheduler state", async () => {
    const mapDir = path.join(TEST_DIR, "map-offset-state");
    const statePath = path.join(mapDir, ".kw-notes", "history-state", "scheduler.json");
    await fse.outputJson(statePath, {
      lastTimedCommitAt: "2026-12-16T11:38:58+08:00",
      pending: [{
        nodeId: "note-one",
        noteUid: FIRST_UID,
        markdownSha256: "a".repeat(64),
        firstDirtyAt: "2026-12-16T11:38:00+08:00",
        lastEditedAt: "2026-12-16T11:38:58+08:00",
      }],
    });
    const fake = createFakeClock("2026-12-16T03:40:00.000Z");
    const scheduler = new NoteHistoryScheduler({
      mapDir,
      clock: fake.clock,
      onDue: async () => ({ completed: [], commitAt: null }),
    });
    const state = await scheduler.getState();
    assert.equal(state.lastTimedCommitAt, "2026-12-16T03:38:58.000Z");
    assert.equal(state.pending[0]?.firstDirtyAt, "2026-12-16T03:38:00.000Z");
    assert.equal(state.pending[0]?.lastEditedAt, "2026-12-16T03:38:58.000Z");
    scheduler.stop();
  });
});
