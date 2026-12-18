import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fse from "fs-extra";
import Fastify, { type FastifyInstance } from "fastify";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "../services/map-service.js";
import { NoteStore, type StoredNoteOperation } from "../services/notes/note-store.js";
import { NoteAssets } from "../services/notes/note-assets.js";
import { computeNoteMarkdownHash, computeNoteRequestHash } from "../services/notes/note-revision.js";
import type { NoteTarget } from "@knowledge-world/shared";
import { createLegacyV0, createTwoMapsV1, FIXTURE_MAP_A, FIXTURE_MAP_B, FIXTURE_USER } from "../test-cases/_fixtures/multi-map/fixtures.js";
import { noteRoutes } from "./note-routes.js";
import { registerMapScopeHook, rewriteExplicitMapRequest } from "./request-scope.js";

const TEST_DIR = path.join(process.cwd(), "data-test-note-routes-isolated");
const IMAGE_FIXTURE = new URL("../../../frontend/e2e/fixtures/notes/math/assets/triangle.png", import.meta.url);
const NOTE_ID = "shared-note";
const NOTE_UID_A = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
const NOTE_UID_B = "f0fcfca0-ecfc-4ff8-a084-73aeb6118ed2";
let mapADir = "";
let mapsDir = "";

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, rewriteUrl: rewriteExplicitMapRequest });
  await registerMapScopeHook(app, TEST_DIR);
  app.decorate("mapService", new MapService(TEST_DIR));
  await app.register(noteRoutes);
  await app.ready();
  return app;
}

function noteUrl(mapId: string, nodeId = NOTE_ID): string {
  return noteUrlForUser(FIXTURE_USER, mapId, nodeId);
}

function noteUrlForUser(userId: string, mapId: string, nodeId = NOTE_ID): string {
  return `/api/users/${userId}/maps/${mapId}/map/nodes/${nodeId}/note`;
}

function notesUrl(mapId: string): string {
  return notesUrlForUser(FIXTURE_USER, mapId);
}

function notesUrlForUser(userId: string, mapId: string): string {
  return `/api/users/${userId}/maps/${mapId}/map/notes`;
}

function recoveryStores(nodeId: string, noteUid: string) {
  const scope = { userId: FIXTURE_USER, mapId: FIXTURE_MAP_A };
  const target: NoteTarget = { ...scope, nodeId, noteUid };
  const dataDir = path.dirname(mapADir);
  return {
    target,
    store: new NoteStore(dataDir, FIXTURE_MAP_A, scope),
    assets: new NoteAssets({ dataDir, dirKey: FIXTURE_MAP_A, scope }),
  };
}

async function recordPendingSave(input: {
  readonly nodeId: string;
  readonly noteUid: string;
  readonly baseRevision: string;
  readonly beforeMarkdown: string;
  readonly desiredMarkdown: string;
  readonly uploadIds?: readonly string[];
  readonly retainedMissingPaths?: readonly string[];
}): Promise<{ readonly requestId: string; readonly target: NoteTarget }> {
  const { target, store, assets } = recoveryStores(input.nodeId, input.noteUid);
  const requestId = randomUUID();
  const uploadIds = [...(input.uploadIds ?? [])];
  const retainedMissingPaths = [...(input.retainedMissingPaths ?? [])];
  const operation: StoredNoteOperation = {
    requestId,
    payloadHash: computeNoteRequestHash([
      "save", target.userId, target.mapId, target.nodeId, target.noteUid,
      input.baseRevision, input.desiredMarkdown, uploadIds, retainedMissingPaths,
    ]),
    kind: "save",
    status: "pending",
    target,
    baseRevision: input.baseRevision,
    desiredMarkdown: input.desiredMarkdown,
    uploadIds,
    retainedMissingPaths,
    createdAt: new Date().toISOString(),
  };
  await store.writeOperation(operation);
  const candidateAssetPaths = await assets.candidateNewAssetPaths(
    target,
    input.desiredMarkdown,
    uploadIds,
    retainedMissingPaths,
  );
  await store.prepareTransaction({
    requestId,
    kind: "save",
    state: "prepared",
    target,
    beforeSha256: computeNoteMarkdownHash(input.beforeMarkdown),
    desiredSha256: computeNoteMarkdownHash(input.desiredMarkdown),
    baseRevision: input.baseRevision,
    uploadIds,
    retainedMissingPaths,
    candidateAssetPaths,
    createdAt: operation.createdAt,
  }, input.beforeMarkdown);
  return { requestId, target };
}
async function seedSameIdentityIdAcrossMaps(): Promise<void> {
  const fixture = await createTwoMapsV1(TEST_DIR);
  mapADir = fixture.mapA.dir;
  mapsDir = path.dirname(fixture.mapA.dir);
  const mapService = new MapService(mapsDir);
  await mapService.addNoteNode(FIXTURE_MAP_A, "root", {
    id: NOTE_ID,
    label: "同名笔记",
    node_type: "page:note",
    note_uid: NOTE_UID_A,
  });
  await mapService.addNoteNode(FIXTURE_MAP_B, "root", {
    id: NOTE_ID,
    label: "同名笔记",
    node_type: "page:note",
    note_uid: NOTE_UID_B,
  });
  await fse.outputFile(path.join(fixture.mapA.dir, "nodes", NOTE_ID, "note.md"), "A-map body\n");
  await fse.outputFile(path.join(fixture.mapB.dir, "nodes", NOTE_ID, "note.md"), "B-map body\n");
}

describe("note routes: creation, scope, revisions, and operation recovery", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    const fixture = await createTwoMapsV1(TEST_DIR);
    mapADir = fixture.mapA.dir;
    mapsDir = path.dirname(fixture.mapA.dir);
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("G07 creates exactly one empty note at root or under a normal node and suggests duplicate labels", async () => {
    const requestId = randomUUID();
    const [create, retry] = await Promise.all([
      app.inject({
        method: "POST",
        url: notesUrl(FIXTURE_MAP_A),
        payload: { parentId: "function", label: "面积课笔记", requestId },
      }),
      app.inject({
        method: "POST",
        url: notesUrl(FIXTURE_MAP_A),
        payload: { parentId: "function", label: "面积课笔记", requestId },
      }),
    ]);
    assert.equal(create.statusCode, 201, create.body);
    assert.equal(retry.statusCode, 201, retry.body);
    const result = create.json<{ nodeId: string; noteUid: string; snapshot: { markdown: string } }>();
    assert.match(result.nodeId, /^note-[a-z]+$/);
    assert.equal(result.snapshot.markdown, "");
    assert.equal(await fse.readFile(path.join(mapADir, "nodes", result.nodeId, "note.md"), "utf8"), "");
    assert.equal(retry.json().nodeId, result.nodeId);

    const duplicate = await app.inject({
      method: "POST",
      url: notesUrl(FIXTURE_MAP_A),
      payload: { parentId: "function", label: "面积课笔记", requestId: randomUUID() },
    });
    assert.equal(duplicate.statusCode, 409);
    assert.equal(duplicate.json().code, "DUPLICATE_LABEL");
    assert.equal(duplicate.json().suggestedLabel, "面积课笔记（2）");

    const rootCreate = await app.inject({
      method: "POST",
      url: notesUrl(FIXTURE_MAP_A),
      payload: { parentId: "root", label: "根笔记", requestId: randomUUID() },
    });
    assert.equal(rootCreate.statusCode, 201, rootCreate.body);

    const childNote = await app.inject({
      method: "POST",
      url: notesUrl(FIXTURE_MAP_A),
      payload: { parentId: result.nodeId, label: "子笔记", requestId: randomUUID() },
    });
    assert.equal(childNote.statusCode, 201, childNote.body);

    const invalidLabel = await app.inject({
      method: "POST",
      url: notesUrl(FIXTURE_MAP_A),
      payload: { parentId: "function", label: "   ", requestId: randomUUID() },
    });
    assert.equal(invalidLabel.statusCode, 400);
    assert.equal(invalidLabel.json().code, "INVALID_NOTE");
  });

  it("G08 isolates identical node IDs by map and treats a note alias as read-only", async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
    await seedSameIdentityIdAcrossMaps();
    const otherUser = "other-user";
    const otherFixture = await createTwoMapsV1(TEST_DIR, otherUser);
    const otherMapsDir = path.dirname(otherFixture.mapA.dir);
    await new MapService(otherMapsDir).addNoteNode(FIXTURE_MAP_A, "root", {
      id: NOTE_ID, label: "另一用户同名笔记", node_type: "page:note", note_uid: "8fe23887-ddb8-457b-8ef0-563f04e9af4e",
    });
    await fse.outputFile(path.join(otherFixture.mapA.dir, "nodes", NOTE_ID, "note.md"), "other-user body\n");
    const legacyUser = "legacy-user";
    const legacyFixture = await createLegacyV0({ root: TEST_DIR, userId: legacyUser, dataVersion: 17 });
    await new MapService(TEST_DIR).addNoteNode(legacyUser, "root", {
      id: "legacy-note", label: "旧布局笔记", node_type: "page:note", note_uid: "aa730d1a-84b2-4fb4-b8c8-1e17d5fedc09",
    });
    await fse.outputFile(path.join(legacyFixture.dir, "nodes", "legacy-note", "note.md"), "legacy body\n");
    app = await buildApp();

    const [readA, readB, readOtherUser, readLegacy] = await Promise.all([
      app.inject({ method: "GET", url: `${noteUrl(FIXTURE_MAP_A)}?expectedNoteUid=${NOTE_UID_A}` }),
      app.inject({ method: "GET", url: `${noteUrl(FIXTURE_MAP_B)}?expectedNoteUid=${NOTE_UID_B}` }),
      app.inject({ method: "GET", url: noteUrlForUser(otherUser, FIXTURE_MAP_A) }),
      app.inject({ method: "GET", url: "/api/map/" + legacyUser + "/nodes/legacy-note/note" }),
    ]);
    assert.equal(readA.statusCode, 200, readA.body);
    assert.equal(readB.statusCode, 200, readB.body);
    assert.equal(readA.json().markdown, "A-map body\n");
    assert.equal(readB.json().markdown, "B-map body\n");
    assert.equal(readOtherUser.statusCode, 200, readOtherUser.body);
    assert.equal(readOtherUser.json().markdown, "other-user body\n");
    assert.equal(readLegacy.statusCode, 200, readLegacy.body);
    assert.equal(readLegacy.json().markdown, "legacy body\n");

    const wrongIdentity = await app.inject({
      method: "GET",
      url: `${noteUrl(FIXTURE_MAP_A)}?expectedNoteUid=${NOTE_UID_B}`,
    });
    assert.equal(wrongIdentity.statusCode, 409);
    assert.equal(wrongIdentity.json().code, "NOTE_IDENTITY_CHANGED");

    await new MapService(mapsDir).addLinkNode(FIXTURE_MAP_A, "root", {
      id: "shared-note-alias",
      label: "引用笔记",
      link_target: NOTE_ID,
    });
    const aliasRead = await app.inject({ method: "GET", url: noteUrl(FIXTURE_MAP_A, "shared-note-alias") });
    assert.equal(aliasRead.statusCode, 200, aliasRead.body);
    assert.equal(aliasRead.json().linkSourceId, "shared-note-alias");
    assert.equal(aliasRead.json().canWrite, false);
    const aliasWrite = await app.inject({
      method: "PUT",
      url: noteUrl(FIXTURE_MAP_A, "shared-note-alias"),
      payload: {
        requestId: randomUUID(), noteUid: NOTE_UID_A, baseRevision: aliasRead.json().revision,
        markdown: "should not write", uploadIds: [], retainedMissingPaths: [],
      },
    });
    assert.equal(aliasWrite.statusCode, 403);
    assert.equal(aliasWrite.json().code, "NOTE_READ_ONLY");
    const current = await app.inject({ method: "GET", url: noteUrl(FIXTURE_MAP_A) });
    assert.equal(current.json().markdown, "A-map body\n");
  });

  it("G09 distinguishes an empty body from missing or invalid UTF-8 and rejects stale writes", async () => {
    const create = await app.inject({
      method: "POST",
      url: notesUrl(FIXTURE_MAP_A),
      payload: { parentId: "function", label: "空笔记", requestId: randomUUID() },
    });
    assert.equal(create.statusCode, 201, create.body);
    const created = create.json<{ nodeId: string; noteUid: string; snapshot: { revision: string } }>();
    const url = noteUrl(FIXTURE_MAP_A, created.nodeId);
    const initial = await app.inject({ method: "GET", url: `${url}?expectedNoteUid=${created.noteUid}` });
    assert.equal(initial.statusCode, 200);
    assert.equal(initial.json().markdown, "");

    const unchanged = await app.inject({
      method: "PUT", url,
      payload: {
        requestId: randomUUID(), noteUid: created.noteUid, baseRevision: initial.json().revision,
        markdown: "", uploadIds: [], retainedMissingPaths: [],
      },
    });
    assert.equal(unchanged.statusCode, 200, unchanged.body);
    assert.equal(unchanged.json().changed, false);

    const saved = await app.inject({
      method: "PUT", url,
      payload: {
        requestId: randomUUID(), noteUid: created.noteUid, baseRevision: initial.json().revision,
        markdown: "## 公式\r\n\r\n底乘高\r\n", uploadIds: [], retainedMissingPaths: [],
      },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().snapshot.markdown, "## 公式\n\n底乘高\n");

    const stale = await app.inject({
      method: "PUT", url,
      payload: {
        requestId: randomUUID(), noteUid: created.noteUid, baseRevision: initial.json().revision,
        markdown: "stale overwrite", uploadIds: [], retainedMissingPaths: [],
      },
    });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().code, "NOTE_CONFLICT");
    const afterStale = await app.inject({ method: "GET", url });
    assert.equal(afterStale.json().markdown, "## 公式\n\n底乘高\n");

    const revisionStore = new NoteStore(mapsDir, FIXTURE_MAP_A, { userId: FIXTURE_USER, mapId: FIXTURE_MAP_A });
    await revisionStore.rotateRevisionGeneration();
    const afterGenerationChange = await app.inject({ method: "GET", url });
    assert.notEqual(afterGenerationChange.json().revision, saved.json().snapshot.revision);
    const preGenerationWrite = await app.inject({
      method: "PUT", url,
      payload: {
        requestId: randomUUID(), noteUid: created.noteUid, baseRevision: saved.json().snapshot.revision,
        markdown: "stale before map restore", uploadIds: [], retainedMissingPaths: [],
      },
    });
    assert.equal(preGenerationWrite.statusCode, 409);
    assert.equal(preGenerationWrite.json().code, "NOTE_CONFLICT");

    const bodyPath = path.join(mapADir, "nodes", created.nodeId, "note.md");
    await fse.remove(bodyPath);
    const missing = await app.inject({ method: "GET", url });
    assert.equal(missing.statusCode, 409);
    assert.equal(missing.json().code, "NOTE_BODY_MISSING");
    await fse.writeFile(bodyPath, Buffer.from([0xC3, 0x28]));
    const invalidUtf8 = await app.inject({ method: "GET", url });
    assert.equal(invalidUtf8.statusCode, 503);
    assert.equal(invalidUtf8.json().code, "NOTE_RECOVERY_REQUIRED");
  });

  it("D2 makes upload cancellation scoped, request-idempotent, and queryable", async () => {
    const createdResponse = await app.inject({
      method: "POST",
      url: notesUrl(FIXTURE_MAP_A),
      payload: { parentId: "function", label: "取消上传笔记", requestId: randomUUID() },
    });
    assert.equal(createdResponse.statusCode, 201, createdResponse.body);
    const created = createdResponse.json<{ nodeId: string; noteUid: string }>();
    const notePath = noteUrl(FIXTURE_MAP_A, created.nodeId);
    const bytes = await fse.readFile(IMAGE_FIXTURE);
    const staged = await app.inject({
      method: "POST",
      url: `${notePath}/uploads`,
      payload: { requestId: randomUUID(), noteUid: created.noteUid, fileName: "triangle.png", mediaType: "image/png", base64: bytes.toString("base64") },
    });
    assert.equal(staged.statusCode, 201, staged.body);
    const uploadId = staged.json<{ uploadId: string }>().uploadId;
    const cancelUrl = `${notePath}/uploads/${uploadId}`;
    const missingRequestId = await app.inject({
      method: "DELETE", url: cancelUrl, payload: { noteUid: created.noteUid },
    });
    assert.equal(missingRequestId.statusCode, 400);

    const requestId = randomUUID();
    const payload = { requestId, noteUid: created.noteUid };
    const [cancelled, retried] = await Promise.all([
      app.inject({ method: "DELETE", url: cancelUrl, payload }),
      app.inject({ method: "DELETE", url: cancelUrl, payload }),
    ]);
    assert.equal(cancelled.statusCode, 200, cancelled.body);
    assert.equal(retried.statusCode, 200, retried.body);
    assert.equal(await fse.pathExists(path.join(mapADir, ".kw-notes", "staging", created.nodeId, created.noteUid, `${uploadId}.bin`)), false);

    const operation = await app.inject({
      method: "GET",
      url: `${notesUrl(FIXTURE_MAP_A)}/operations/${requestId}`,
    });
    assert.equal(operation.statusCode, 200, operation.body);
    assert.equal(operation.json().status, "applied");

    const reused = await app.inject({
      method: "DELETE", url: `${notePath}/uploads/${randomUUID()}`, payload,
    });
    assert.equal(reused.statusCode, 409);
    assert.equal(reused.json().code, "REQUEST_REUSED");
  });

  it("G11 stages one image, atomically publishes its content-addressed path, and serves only referenced bytes", async () => {
    const createdResponse = await app.inject({
      method: "POST",
      url: notesUrl(FIXTURE_MAP_A),
      payload: { parentId: "function", label: "配图笔记", requestId: randomUUID() },
    });
    assert.equal(createdResponse.statusCode, 201, createdResponse.body);
    const created = createdResponse.json<{ nodeId: string; noteUid: string; snapshot: { revision: string } }>();
    const noteUrlForCreated = noteUrl(FIXTURE_MAP_A, created.nodeId);
    const bytes = await fse.readFile(IMAGE_FIXTURE);
    const stageRequestId = randomUUID();
    const stagedResponse = await app.inject({
      method: "POST",
      url: `${noteUrlForCreated}/uploads`,
      payload: {
        requestId: stageRequestId,
        noteUid: created.noteUid,
        fileName: "triangle.png",
        mediaType: "image/png",
        base64: bytes.toString("base64"),
      },
    });
    assert.equal(stagedResponse.statusCode, 201, stagedResponse.body);
    const staged = stagedResponse.json<{ uploadId: string; path: string; sha256: string; byteLength: number }>();
    assert.equal(staged.uploadId, stageRequestId);
    assert.match(staged.path, /^\.\/assets\/[a-f0-9]{64}\.png$/);
    assert.equal(staged.byteLength, bytes.byteLength);

    const markdown = `![课堂截图](${staged.path})`;
    const saved = await app.inject({
      method: "PUT",
      url: noteUrlForCreated,
      payload: {
        requestId: randomUUID(), noteUid: created.noteUid, baseRevision: created.snapshot.revision,
        markdown, uploadIds: [staged.uploadId], retainedMissingPaths: [],
      },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const snapshot = saved.json<{ snapshot: { assets: Array<{ path: string; sha256: string; byteLength: number; missing: boolean }> } }>().snapshot;
    assert.deepEqual(snapshot.assets, [{ path: staged.path, sha256: staged.sha256, byteLength: staged.byteLength, mediaType: "image/png", missing: false }]);
    assert.deepEqual(await fse.readFile(path.join(mapADir, "nodes", created.nodeId, "assets", path.basename(staged.path))), bytes);

    const assetResponse = await app.inject({
      method: "GET",
      url: `${noteUrlForCreated}/assets/${path.basename(staged.path)}?noteUid=${created.noteUid}`,
    });
    assert.equal(assetResponse.statusCode, 200, assetResponse.body);
    assert.equal(assetResponse.headers["content-type"], "image/png");
    assert.deepEqual(assetResponse.rawPayload, bytes);
    const unreferenced = await app.inject({
      method: "GET",
      url: `${noteUrlForCreated}/assets/${"b".repeat(64)}.png?noteUid=${created.noteUid}`,
    });
    assert.equal(unreferenced.statusCode, 409);
    assert.equal(unreferenced.json().code, "NOTE_ASSET_MISSING");
    assert.equal(await fse.pathExists(path.join(mapADir, ".kw-notes", "staging", created.nodeId, created.noteUid, `${staged.uploadId}.bin`)), false);
  });
  it("G10 makes save retries idempotent and rejects a reused request ID with a changed payload", async () => {
    const create = await app.inject({
      method: "POST",
      url: notesUrl(FIXTURE_MAP_A),
      payload: { parentId: "function", label: "重试笔记", requestId: randomUUID() },
    });
    const created = create.json<{ nodeId: string; noteUid: string }>();
    const url = noteUrl(FIXTURE_MAP_A, created.nodeId);
    const current = await app.inject({ method: "GET", url });
    const requestId = randomUUID();
    const payload = {
      requestId, noteUid: created.noteUid, baseRevision: current.json().revision,
      markdown: "一次生效\n", uploadIds: [], retainedMissingPaths: [],
    };
    const [first, retry] = await Promise.all([
      app.inject({ method: "PUT", url, payload }),
      app.inject({ method: "PUT", url, payload }),
    ]);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(retry.statusCode, 200, retry.body);
    assert.equal(first.json().changed, true);
    assert.equal(retry.json().snapshot.revision, first.json().snapshot.revision);

    const reused = await app.inject({
      method: "PUT", url,
      payload: { ...payload, markdown: "不同载荷\n" },
    });
    assert.equal(reused.statusCode, 409);
    assert.equal(reused.json().code, "REQUEST_REUSED");

    const operation = await app.inject({
      method: "GET",
      url: `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/map/notes/operations/${requestId}`,
    });
    assert.equal(operation.statusCode, 200, operation.body);
    assert.equal(operation.json().status, "applied");
    assert.equal(operation.json().revision, first.json().snapshot.revision);

    await app.close();
    app = await buildApp();
    const retryAfterRestart = await app.inject({ method: "PUT", url, payload });
    assert.equal(retryAfterRestart.statusCode, 200, retryAfterRestart.body);
    assert.equal(retryAfterRestart.json().snapshot.revision, first.json().snapshot.revision);
    const otherMapOperation = await app.inject({
      method: "GET",
      url: `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_B}/map/notes/operations/${requestId}`,
    });
    assert.equal(otherMapOperation.statusCode, 200, otherMapOperation.body);
    assert.equal(otherMapOperation.json().status, "unknown");
  });
  it("D3 preserves uploads and the transaction when recovery sees a changed note identity", async () => {
    const createdResponse = await app.inject({
      method: "POST",
      url: notesUrl(FIXTURE_MAP_A),
      payload: { parentId: "function", label: "身份变化恢复笔记", requestId: randomUUID() },
    });
    assert.equal(createdResponse.statusCode, 201, createdResponse.body);
    const created = createdResponse.json<{ nodeId: string; noteUid: string; snapshot: { revision: string } }>();
    const url = noteUrl(FIXTURE_MAP_A, created.nodeId);
    const bytes = await fse.readFile(IMAGE_FIXTURE);
    const staged = await app.inject({
      method: "POST",
      url: `${url}/uploads`,
      payload: {
        requestId: randomUUID(), noteUid: created.noteUid, fileName: "triangle.png",
        mediaType: "image/png", base64: bytes.toString("base64"),
      },
    });
    assert.equal(staged.statusCode, 201, staged.body);
    const upload = staged.json<{ uploadId: string; path: string }>();
    const desiredMarkdown = `![截图](${upload.path})`;
    const pending = await recordPendingSave({
      nodeId: created.nodeId,
      noteUid: created.noteUid,
      baseRevision: created.snapshot.revision,
      beforeMarkdown: "",
      desiredMarkdown,
      uploadIds: [upload.uploadId],
    });

    const nodeJsonPath = path.join(mapADir, "nodes", created.nodeId, "node.json");
    const nodeJson = await fse.readJson(nodeJsonPath) as Record<string, unknown>;
    await fse.writeJson(nodeJsonPath, { ...nodeJson, note_uid: randomUUID() });
    await app.close();
    app = await buildApp();

    const read = await app.inject({ method: "GET", url });
    assert.equal(read.statusCode, 503, read.body);
    assert.equal(read.json().code, "NOTE_RECOVERY_REQUIRED");
    assert.equal(await fse.readFile(path.join(mapADir, "nodes", created.nodeId, "note.md"), "utf8"), "");
    assert.equal(await fse.pathExists(path.join(mapADir, ".kw-notes", "staging", created.nodeId, created.noteUid, `${upload.uploadId}.bin`)), true);
    assert.equal(await fse.pathExists(path.join(mapADir, ".kw-notes", "transactions", pending.requestId, "record.json")), true);
  });

  it("G14 rolls back an interrupted prepared publish and removes only its staged image", async () => {
    const createdResponse = await app.inject({
      method: "POST",
      url: notesUrl(FIXTURE_MAP_A),
      payload: { parentId: "function", label: "Recovery rollback", requestId: randomUUID() },
    });
    assert.equal(createdResponse.statusCode, 201, createdResponse.body);
    const created = createdResponse.json<{ nodeId: string; noteUid: string; snapshot: { revision: string } }>();
    const url = noteUrl(FIXTURE_MAP_A, created.nodeId);
    const imageBytes = await fse.readFile(IMAGE_FIXTURE);
    const staged = await app.inject({
      method: "POST",
      url: `${url}/uploads`,
      payload: {
        requestId: randomUUID(), noteUid: created.noteUid, fileName: "triangle.png",
        mediaType: "image/png", base64: imageBytes.toString("base64"),
      },
    });
    assert.equal(staged.statusCode, 201, staged.body);
    const upload = staged.json<{ uploadId: string; path: string }>();
    const pending = await recordPendingSave({
      nodeId: created.nodeId,
      noteUid: created.noteUid,
      baseRevision: created.snapshot.revision,
      beforeMarkdown: "",
      desiredMarkdown: `![Image](${upload.path})`,
      uploadIds: [upload.uploadId],
    });

    await app.close();
    app = await buildApp();
    const read = await app.inject({ method: "GET", url });
    assert.equal(read.statusCode, 200, read.body);
    assert.equal(read.json().markdown, "");
    const operation = await app.inject({
      method: "GET",
      url: `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/map/notes/operations/${pending.requestId}`,
    });
    assert.equal(operation.json().status, "failed");
    assert.equal(operation.json().errorCode, "NOTE_RECOVERY_REQUIRED");
    assert.equal(await fse.pathExists(path.join(mapADir, ".kw-notes", "staging", created.nodeId, created.noteUid, `${upload.uploadId}.bin`)), false);
    assert.equal(await fse.pathExists(path.join(mapADir, ".kw-notes", "transactions", pending.requestId, "record.json")), false);
  });

  it("G15 completes a published save with a lost receipt and repeats recovery idempotently", async () => {
    const createdResponse = await app.inject({
      method: "POST",
      url: notesUrl(FIXTURE_MAP_A),
      payload: { parentId: "function", label: "Recovery published", requestId: randomUUID() },
    });
    assert.equal(createdResponse.statusCode, 201, createdResponse.body);
    const created = createdResponse.json<{ nodeId: string; noteUid: string; snapshot: { revision: string } }>();
    const url = noteUrl(FIXTURE_MAP_A, created.nodeId);
    const imageBytes = await fse.readFile(IMAGE_FIXTURE);
    const staged = await app.inject({
      method: "POST",
      url: `${url}/uploads`,
      payload: {
        requestId: randomUUID(), noteUid: created.noteUid, fileName: "triangle.png",
        mediaType: "image/png", base64: imageBytes.toString("base64"),
      },
    });
    assert.equal(staged.statusCode, 201, staged.body);
    const upload = staged.json<{ uploadId: string; path: string }>();
    const desiredMarkdown = `![Image](${upload.path})`;
    const pending = await recordPendingSave({
      nodeId: created.nodeId,
      noteUid: created.noteUid,
      baseRevision: created.snapshot.revision,
      beforeMarkdown: "",
      desiredMarkdown,
      uploadIds: [upload.uploadId],
    });
    const { store, assets } = recoveryStores(created.nodeId, created.noteUid);
    const transaction = await store.readTransaction(pending.requestId);
    assert.ok(transaction);
    await assets.publish(pending.target, desiredMarkdown, [upload.uploadId], [], () => store.writeBody(pending.target, desiredMarkdown));
    await store.writeTransaction({ ...transaction, state: "published" });

    await app.close();
    app = await buildApp();
    const readAfterRestart = await app.inject({ method: "GET", url });
    assert.equal(readAfterRestart.statusCode, 200, readAfterRestart.body);
    assert.equal(readAfterRestart.json().markdown, desiredMarkdown);
    const operationUrl = `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/map/notes/operations/${pending.requestId}`;
    const operation = await app.inject({ method: "GET", url: operationUrl });
    assert.equal(operation.json().status, "applied");
    const secondRead = await app.inject({ method: "GET", url });
    const secondOperation = await app.inject({ method: "GET", url: operationUrl });
    assert.equal(secondRead.statusCode, 200, secondRead.body);
    assert.equal(secondRead.json().markdown, desiredMarkdown);
    assert.equal(secondOperation.json().status, "applied");
    assert.equal(await fse.pathExists(path.join(mapADir, ".kw-notes", "transactions", pending.requestId)), false);
    assert.equal(await fse.readFile(path.join(mapADir, "nodes", created.nodeId, "assets", path.basename(upload.path)), "base64"), imageBytes.toString("base64"));
  });

  it("G15 preserves a third body and recovery evidence when no transaction image matches", async () => {
    const createdResponse = await app.inject({
      method: "POST",
      url: notesUrl(FIXTURE_MAP_A),
      payload: { parentId: "function", label: "Recovery unknown", requestId: randomUUID() },
    });
    assert.equal(createdResponse.statusCode, 201, createdResponse.body);
    const created = createdResponse.json<{ nodeId: string; noteUid: string; snapshot: { revision: string } }>();
    const pending = await recordPendingSave({
      nodeId: created.nodeId,
      noteUid: created.noteUid,
      baseRevision: created.snapshot.revision,
      beforeMarkdown: "",
      desiredMarkdown: "prepared text\n",
    });
    const thirdBody = "independent edit\n";
    await fse.writeFile(path.join(mapADir, "nodes", created.nodeId, "note.md"), thirdBody, "utf8");

    await app.close();
    app = await buildApp();
    const read = await app.inject({ method: "GET", url: noteUrl(FIXTURE_MAP_A, created.nodeId) });
    assert.equal(read.statusCode, 503, read.body);
    assert.equal(read.json().code, "NOTE_RECOVERY_REQUIRED");
    assert.equal(await fse.readFile(path.join(mapADir, "nodes", created.nodeId, "note.md"), "utf8"), thirdBody);
    assert.equal(await fse.pathExists(path.join(mapADir, ".kw-notes", "transactions", pending.requestId, "record.json")), true);
    const operation = await app.inject({
      method: "GET",
      url: `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/map/notes/operations/${pending.requestId}`,
    });
    assert.equal(operation.json().status, "pending");
  });

  it("reads a note without waiting for a long map write lock (chat turn)", async () => {
    const create = await app.inject({
      method: "POST",
      url: notesUrl(FIXTURE_MAP_A),
      payload: { parentId: "function", label: "Lock free read", requestId: randomUUID() },
    });
    assert.equal(create.statusCode, 201, create.body);
    const created = create.json<{ nodeId: string; noteUid: string }>();
    const mapService = new MapService(mapsDir);
    let acquired: () => void = () => {};
    let release: () => void = () => {};
    const acquiredPromise = new Promise<void>((resolve) => { acquired = resolve; });
    const lockHeld = mapService.withWriteLock(FIXTURE_MAP_A, async () => {
      acquired();
      await new Promise<void>((resolve) => { release = resolve; });
    });
    await acquiredPromise;
    const startedAt = Date.now();
    const read = await app.inject({
      method: "GET",
      url: `${noteUrl(FIXTURE_MAP_A, created.nodeId)}?expectedNoteUid=${created.noteUid}`,
    });
    const elapsed = Date.now() - startedAt;
    release();
    await lockHeld;
    assert.equal(read.statusCode, 200, read.body);
    assert.ok(elapsed < 1000, `note read waited ${elapsed}ms for a long map write lock`);
    const operation = await app.inject({
      method: "GET",
      url: `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/map/notes/operations/${randomUUID()}`,
    });
    assert.equal(operation.statusCode, 200, operation.body);
  });

  it("G20 keeps the revision endpoint in sync with save CAS and rejects stale writes with currentRevision", async () => {
    const create = await app.inject({
      method: "POST",
      url: notesUrl(FIXTURE_MAP_A),
      payload: { parentId: "function", label: "Revision 同步笔记", requestId: randomUUID() },
    });
    assert.equal(create.statusCode, 201, create.body);
    const created = create.json<{ nodeId: string; noteUid: string; snapshot: { revision: string } }>();
    const url = noteUrl(FIXTURE_MAP_A, created.nodeId);
    const revisionUrl = `${url}/revision?noteUid=${created.noteUid}`;

    const initialRevision = await app.inject({ method: "GET", url: revisionUrl });
    assert.equal(initialRevision.statusCode, 200, initialRevision.body);
    assert.equal(initialRevision.json().nodeId, created.nodeId);
    assert.equal(initialRevision.json().noteUid, created.noteUid);
    assert.equal(initialRevision.json().revision, created.snapshot.revision);
    assert.deepEqual(initialRevision.json().history, { available: false, lastCommit: null, pending: false });

    const saved = await app.inject({
      method: "PUT",
      url,
      payload: {
        requestId: randomUUID(), noteUid: created.noteUid, baseRevision: created.snapshot.revision,
        markdown: "client B\n", uploadIds: [], retainedMissingPaths: [],
      },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const nextRevision = saved.json<{ snapshot: { revision: string } }>().snapshot.revision;
    assert.notEqual(nextRevision, created.snapshot.revision);

    const afterSaveRevision = await app.inject({ method: "GET", url: revisionUrl });
    assert.equal(afterSaveRevision.statusCode, 200, afterSaveRevision.body);
    assert.equal(afterSaveRevision.json().revision, nextRevision);

    const stale = await app.inject({
      method: "PUT",
      url,
      payload: {
        requestId: randomUUID(), noteUid: created.noteUid, baseRevision: created.snapshot.revision,
        markdown: "client A stale\n", uploadIds: [], retainedMissingPaths: [],
      },
    });
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().code, "NOTE_CONFLICT");
    assert.equal(stale.json().currentRevision, nextRevision);

    const body = await app.inject({ method: "GET", url });
    assert.equal(body.statusCode, 200, body.body);
    assert.equal(body.json().markdown, "client B\n");
  });

  it("G21 allows only one concurrent save from the same baseRevision", async () => {
    const create = await app.inject({
      method: "POST",
      url: notesUrl(FIXTURE_MAP_A),
      payload: { parentId: "function", label: "并发保存笔记", requestId: randomUUID() },
    });
    assert.equal(create.statusCode, 201, create.body);
    const created = create.json<{ nodeId: string; noteUid: string; snapshot: { revision: string } }>();
    const url = noteUrl(FIXTURE_MAP_A, created.nodeId);
    const [left, right] = await Promise.all([
      app.inject({
        method: "PUT", url,
        payload: {
          requestId: randomUUID(), noteUid: created.noteUid, baseRevision: created.snapshot.revision,
          markdown: "first writer\n", uploadIds: [], retainedMissingPaths: [],
        },
      }),
      app.inject({
        method: "PUT", url,
        payload: {
          requestId: randomUUID(), noteUid: created.noteUid, baseRevision: created.snapshot.revision,
          markdown: "second writer\n", uploadIds: [], retainedMissingPaths: [],
        },
      }),
    ]);
    const statuses = [left.statusCode, right.statusCode].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409], `${left.body}\n${right.body}`);
    const winner = left.statusCode === 200 ? left : right;
    const loser = left.statusCode === 200 ? right : left;
    assert.equal(loser.json().code, "NOTE_CONFLICT");
    const winnerRevision = winner.json<{ snapshot: { revision: string; markdown: string } }>().snapshot.revision;
    assert.equal(loser.json().currentRevision, winnerRevision);
    const read = await app.inject({ method: "GET", url });
    assert.equal(read.json().markdown, winner.json<{ snapshot: { markdown: string } }>().snapshot.markdown);
  });

  it("G22 reads revision through a soft link but still rejects writes to the link", async () => {
    const create = await app.inject({
      method: "POST",
      url: notesUrl(FIXTURE_MAP_A),
      payload: { parentId: "function", label: "软链版本号笔记", requestId: randomUUID() },
    });
    assert.equal(create.statusCode, 201, create.body);
    const created = create.json<{ nodeId: string; noteUid: string; snapshot: { revision: string } }>();
    await new MapService(mapsDir).addLinkNode(FIXTURE_MAP_A, "root", {
      id: "revision-note-alias",
      label: "版本号引用",
      link_target: created.nodeId,
    });
    const aliasUrl = noteUrl(FIXTURE_MAP_A, "revision-note-alias");
    const aliasRevision = await app.inject({ method: "GET", url: `${aliasUrl}/revision?noteUid=${created.noteUid}` });
    assert.equal(aliasRevision.statusCode, 200, aliasRevision.body);
    assert.equal(aliasRevision.json().nodeId, created.nodeId);
    assert.equal(aliasRevision.json().noteUid, created.noteUid);
    assert.equal(aliasRevision.json().revision, created.snapshot.revision);

    const aliasWrite = await app.inject({
      method: "PUT", url: aliasUrl,
      payload: {
        requestId: randomUUID(), noteUid: created.noteUid, baseRevision: created.snapshot.revision,
        markdown: "link must not write\n", uploadIds: [], retainedMissingPaths: [],
      },
    });
    assert.equal(aliasWrite.statusCode, 403, aliasWrite.body);
    assert.equal(aliasWrite.json().code, "NOTE_READ_ONLY");
  });

  it("G23 returns 404/409 for missing nodes and mismatched note identity on revision reads", async () => {
    const create = await app.inject({
      method: "POST",
      url: notesUrl(FIXTURE_MAP_A),
      payload: { parentId: "function", label: "身份校验笔记", requestId: randomUUID() },
    });
    const created = create.json<{ nodeId: string; noteUid: string }>();
    const missing = await app.inject({
      method: "GET",
      url: `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/map/nodes/does-not-exist/note/revision?noteUid=${created.noteUid}`,
    });
    assert.equal(missing.statusCode, 404, missing.body);
    assert.equal(missing.json().code, "NOTE_NOT_FOUND");
    const wrongIdentity = await app.inject({
      method: "GET",
      url: `${noteUrl(FIXTURE_MAP_A, created.nodeId)}/revision?noteUid=${NOTE_UID_B}`,
    });
    assert.equal(wrongIdentity.statusCode, 409, wrongIdentity.body);
    assert.equal(wrongIdentity.json().code, "NOTE_IDENTITY_CHANGED");
  });
});
