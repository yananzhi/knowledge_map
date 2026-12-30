import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { noteOutlineStateRoutes } from "./note-outline-state-routes.js";

const NOTE_UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
const OTHER_NOTE_UID = "8de9b67f-5e7b-4b0a-a5d1-32a76b55abc1";

describe("Note outline memory state API", () => {
  let app: Fastify.FastifyInstance;

  async function buildApp(): Promise<Fastify.FastifyInstance> {
    const instance = Fastify();
    instance.register(cors, { origin: true });
    await instance.register(noteOutlineStateRoutes);
    await instance.ready();
    return instance;
  }

  beforeEach(async () => {
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
  });

  it("GET returns default empty collapsedKeys for an unseen note", async () => {
    const res = await app.inject({ method: "GET", url: `/api/note-outline-state/u1/${NOTE_UID}` });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { collapsedKeys: [] });
  });

  it("PUT stores collapsedKeys in memory and GET reads them back isolated per user and note", async () => {
    const put = await app.inject({
      method: "PUT",
      url: `/api/note-outline-state/u1/${NOTE_UID}`,
      payload: { collapsedKeys: ["0", "0.1"] },
    });
    assert.equal(put.statusCode, 200);
    assert.deepEqual(put.json(), { collapsedKeys: ["0", "0.1"] });

    const get = await app.inject({ method: "GET", url: `/api/note-outline-state/u1/${NOTE_UID}` });
    assert.deepEqual(get.json(), { collapsedKeys: ["0", "0.1"] });

    const otherUser = await app.inject({ method: "GET", url: `/api/note-outline-state/u2/${NOTE_UID}` });
    assert.deepEqual(otherUser.json(), { collapsedKeys: [] });
    const otherNote = await app.inject({ method: "GET", url: `/api/note-outline-state/u1/${OTHER_NOTE_UID}` });
    assert.deepEqual(otherNote.json(), { collapsedKeys: [] });
  });

  it("deduplicates saved keys and supports replacing with empty list", async () => {
    const put = await app.inject({
      method: "PUT",
      url: `/api/note-outline-state/u1/${NOTE_UID}`,
      payload: { collapsedKeys: ["a", "a", "b"] },
    });
    assert.deepEqual(put.json(), { collapsedKeys: ["a", "b"] });

    const cleared = await app.inject({
      method: "PUT",
      url: `/api/note-outline-state/u1/${NOTE_UID}`,
      payload: { collapsedKeys: [] },
    });
    assert.deepEqual(cleared.json(), { collapsedKeys: [] });
    const get = await app.inject({ method: "GET", url: `/api/note-outline-state/u1/${NOTE_UID}` });
    assert.deepEqual(get.json(), { collapsedKeys: [] });
  });

  it("returns 400 on invalid params or body", async () => {
    const badUser = await app.inject({ method: "GET", url: `/api/note-outline-state/bad%20user/${NOTE_UID}` });
    assert.equal(badUser.statusCode, 400);
    const badNote = await app.inject({ method: "GET", url: "/api/note-outline-state/u1/not-a-uuid" });
    assert.equal(badNote.statusCode, 400);
    const badBody = await app.inject({
      method: "PUT",
      url: `/api/note-outline-state/u1/${NOTE_UID}`,
      payload: { collapsedKeys: "not-an-array" },
    });
    assert.equal(badBody.statusCode, 400);
  });

  it("state is lost when the backend app is rebuilt (process restart semantics)", async () => {
    await app.inject({
      method: "PUT",
      url: `/api/note-outline-state/u1/${NOTE_UID}`,
      payload: { collapsedKeys: ["0"] },
    });
    await app.close();
    app = await buildApp();
    const res = await app.inject({ method: "GET", url: `/api/note-outline-state/u1/${NOTE_UID}` });
    assert.deepEqual(res.json(), { collapsedKeys: [] });
  });
});