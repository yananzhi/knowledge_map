import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fse from "fs-extra";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, it } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "../services/map-service.js";
import { ChatService } from "../services/chat-service.js";
import { createTwoMapsV1, FIXTURE_MAP_A, FIXTURE_USER } from "../test-cases/_fixtures/multi-map/fixtures.js";
import { noteRoutes } from "./note-routes.js";
import { registerMapScopeHook, rewriteExplicitMapRequest } from "./request-scope.js";

const TEST_DIR = path.join(process.cwd(), "data-test-note-from-message-isolated");
const NOTE_ID = "area-notes";
const NOTE_UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
let mapADir = "";

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, rewriteUrl: rewriteExplicitMapRequest });
  await registerMapScopeHook(app, TEST_DIR);
  app.decorate("mapService", new MapService(TEST_DIR));
  await app.register(noteRoutes);
  await app.ready();
  return app;
}

function mapUrl(suffix: string): string {
  return `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/map/${suffix}`;
}

async function seedAssistantAnswer(content: string): Promise<{ sessionId: string; answerId: string }> {
  const chat = new ChatService(path.dirname(mapADir));
  const session = await chat.createSession(FIXTURE_MAP_A, { title: "note source" });
  const updated = await chat.appendMessage(FIXTURE_MAP_A, session.id, {
    role: "assistant",
    content,
    ts: "2026-12-16T00:00:00.000Z",
  });
  const answer = updated?.messages.at(-1);
  assert.ok(answer);
  return { sessionId: session.id, answerId: answer.id };
}

describe("note proposals from an assistant answer", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    const fixture = await createTwoMapsV1(TEST_DIR);
    mapADir = fixture.mapA.dir;
    const mapService = new MapService(path.dirname(mapADir));
    await mapService.addNoteNode(FIXTURE_MAP_A, "root", {
      id: NOTE_ID,
      label: "Answer note",
      node_type: "page:note",
      note_uid: NOTE_UID,
    });
    await fse.outputFile(path.join(mapADir, "nodes", NOTE_ID, "note.md"), "Base body");
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("creates a ready proposal from a selected answer and applies it through the normal flow", async () => {
    const { sessionId, answerId } = await seedAssistantAnswer("Answer body with detail");
    const create = await app.inject({
      method: "POST",
      url: mapUrl("notes/proposals/from-message"),
      payload: {
        requestId: randomUUID(),
        sessionId,
        answerId,
        selectedText: "Answer body",
        mode: "append",
        target: { kind: "existing", nodeId: NOTE_ID, noteUid: NOTE_UID },
      },
    });
    assert.equal(create.statusCode, 201, create.body);
    const proposal = create.json() as {
      proposalId: string;
      kind: string;
      status: string;
      target: { nodeId: string; noteUid: string };
    };
    assert.equal(proposal.kind, "change");
    assert.equal(proposal.status, "ready");
    assert.equal(proposal.target.nodeId, NOTE_ID);

    const noteRes = await app.inject({
      method: "GET",
      url: `${mapUrl(`nodes/${NOTE_ID}/note`)}?noteUid=${NOTE_UID}`,
    });
    assert.equal(noteRes.statusCode, 200, noteRes.body);
    const snapshot = noteRes.json() as { revision: string; markdown: string };
    assert.equal(snapshot.markdown, "Base body");
    const apply = await app.inject({
      method: "POST",
      url: mapUrl(`notes/proposals/${proposal.proposalId}/apply`),
      payload: {
        requestId: randomUUID(),
        noteUid: NOTE_UID,
        baseRevision: snapshot.revision,
      },
    });
    assert.equal(apply.statusCode, 200, apply.body);
    assert.equal((apply.json() as { status: string }).status, "applied");
    const after = await app.inject({
      method: "GET",
      url: `${mapUrl(`nodes/${NOTE_ID}/note`)}?noteUid=${NOTE_UID}`,
    });
    assert.equal((after.json() as { markdown: string }).markdown, "Base body\n\nAnswer body");
  });

  it("rejects a missing session, a missing answer, and a stale selection", async () => {
    const missingSession = await app.inject({
      method: "POST",
      url: mapUrl("notes/proposals/from-message"),
      payload: {
        requestId: randomUUID(),
        sessionId: "missing-session",
        answerId: "missing-answer",
        target: { kind: "existing", nodeId: NOTE_ID, noteUid: NOTE_UID },
      },
    });
    assert.equal(missingSession.statusCode, 404);

    const { sessionId, answerId } = await seedAssistantAnswer("Answer body");
    const missingAnswer = await app.inject({
      method: "POST",
      url: mapUrl("notes/proposals/from-message"),
      payload: {
        requestId: randomUUID(),
        sessionId,
        answerId: "missing-answer",
        target: { kind: "existing", nodeId: NOTE_ID, noteUid: NOTE_UID },
      },
    });
    assert.equal(missingAnswer.statusCode, 404);

    const stale = await app.inject({
      method: "POST",
      url: mapUrl("notes/proposals/from-message"),
      payload: {
        requestId: randomUUID(),
        sessionId,
        answerId,
        selectedText: "no longer there",
        target: { kind: "existing", nodeId: NOTE_ID, noteUid: NOTE_UID },
      },
    });
    assert.equal(stale.statusCode, 409);
  });
});
