import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { ChatService } from "./chat-service.js";

const TEST_DIR = path.join(process.cwd(), `data-test-chat-index-concurrency-${process.pid}`);

describe("ChatService index concurrency", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("parallel createSession across instances preserves every session in _index.json", async () => {
    const a = new ChatService(TEST_DIR);
    const b = new ChatService(TEST_DIR);
    await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        (i % 2 === 0 ? a : b).createSession("u1", { title: `t-${i}` }),
      ),
    );
    const index = await a.readIndex("u1");
    assert.equal(index.sessions.length, 24);
    assert.ok(index.active_session_id);
    for (const meta of index.sessions) {
      const session = await a.readSession("u1", meta.id);
      assert.ok(session, `session ${meta.id} must exist`);
    }
    const dir = path.join(TEST_DIR, "u1", "chat-sessions");
    const tmpFiles = (await fse.readdir(dir)).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(tmpFiles, [], "atomic index writes must not leave tmp files");
  });

  it("parallel setActiveSession/archive/delete serialize without losing index entries", async () => {
    const svc = new ChatService(TEST_DIR);
    const created = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        svc.createSession("u1", { title: `s-${i}` }),
      ),
    );
    // Recreate explicit sessions so setActive can target each one.
    const ids = created.map((s) => s.id);
    await Promise.all([
      ...ids.slice(0, 4).map((id) => svc.setActiveSession("u1", id)),
      ...ids.slice(4, 6).map((id) => svc.archiveSession("u1", id)),
      svc.deleteSession("u1", ids[7]!),
    ]);
    const index = await svc.readIndex("u1");
    assert.equal(index.sessions.length, 7, "delete removes exactly one entry");
    assert.equal(index.sessions.filter((s) => s.archived).length, 2, "both archives kept");
    assert.ok(index.active_session_id);
    assert.ok(index.sessions.some((s) => s.id === index.active_session_id));
    assert.equal(index.sessions.some((s) => s.id === ids[7]), false);
  });

  it("parallel appends across sessions plus archive/delete keep every message count and index entry", async () => {
    const svc = new ChatService(TEST_DIR);
    const created = await Promise.all(
      Array.from({ length: 6 }, (_, i) => svc.createSession("u1", { title: `append-${i}` })),
    );
    const appended = created.slice(0, 4);
    await Promise.all([
      ...appended.map((session, i) =>
        Promise.all(
          Array.from({ length: 4 }, (_, j) =>
            svc.appendMessage("u1", session.id, {
              role: "user",
              content: `msg-${i}-${j}`,
              ts: new Date().toISOString(),
            }),
          ),
        ),
      ),
      svc.archiveSession("u1", created[4]!.id),
      svc.deleteSession("u1", created[5]!.id),
    ]);
    const index = await svc.readIndex("u1");
    assert.equal(index.sessions.length, 5);
    assert.equal(index.sessions.some((s) => s.id === created[5]!.id), false);
    assert.equal(index.sessions.find((s) => s.id === created[4]!.id)?.archived, true);
    for (const session of appended) {
      assert.equal(index.sessions.find((s) => s.id === session.id)?.message_count, 4);
      const read = await svc.readSession("u1", session.id);
      assert.equal(read?.messages.length, 4);
    }
    const dir = path.join(TEST_DIR, "u1", "chat-sessions");
    assert.deepEqual((await fse.readdir(dir)).filter((f) => f.endsWith(".tmp")), []);
  });
});
