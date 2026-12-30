import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fse from "fs-extra";
import Fastify, { type FastifyInstance } from "fastify";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  NoteHistoryDetailSchema,
  NoteHistoryPageSchema,
  type NoteHistoryDetail,
  type NoteHistoryPage,
  type NoteRestorePreview,
  type NoteRestoreResult,
  type NoteSnapshot,
} from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../_test-utils.js";
import { MapService } from "../map-service.js";
import { GitStateService } from "../git-state-service.js";
import { createTwoMapsV1, FIXTURE_MAP_A, FIXTURE_USER } from "../../test-cases/_fixtures/multi-map/fixtures.js";
import { historyRoutes } from "../../routes/history-routes.js";
import { noteRoutes } from "../../routes/note-routes.js";
import { registerMapScopeHook, rewriteExplicitMapRequest } from "../../routes/request-scope.js";
import { NoteHistoryScheduler } from "./note-history-scheduler.js";

const TEST_DIR = path.join(process.cwd(), "data-test-note-history-restore-isolated");
const NOTE_ID = "area-notes";
const NOTE_UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
const RED_IMAGE = new URL("../../../../frontend/e2e/fixtures/notes/math/assets/triangle.png", import.meta.url);
const BLUE_IMAGE = new URL("../../../../frontend/e2e/fixtures/notes/review/assets/triangle.png", import.meta.url);
let mapDir = "";
let app: FastifyInstance;

function noteUrl(): string {
  return `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/map/nodes/${NOTE_ID}/note`;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readNote(): Promise<NoteSnapshot> {
  const response = await app.inject({ method: "GET", url: `${noteUrl()}?expectedNoteUid=${NOTE_UID}` });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<NoteSnapshot>();
}

async function seedNote(redBytes: Buffer): Promise<void> {
  const fixture = await createTwoMapsV1(TEST_DIR);
  mapDir = fixture.mapA.dir;
  const mapService = new MapService(path.dirname(mapDir));
  await mapService.addNoteNode(FIXTURE_MAP_A, "root", {
    id: NOTE_ID,
    label: "面积课笔记",
    node_type: "page:note",
    note_uid: NOTE_UID,
  });
  const noteDir = path.join(mapDir, "nodes", NOTE_ID);
  await fse.outputFile(path.join(noteDir, "note.md"), `## 公式\n\n![红图](./assets/${sha256(redBytes)}.png)\n`);
  await fse.outputFile(path.join(noteDir, "assets", `${sha256(redBytes)}.png`), redBytes);
}

async function saveVersion(requestId: string, baseRevision: string, message: string) {
  return app.inject({
    method: "POST",
    url: `${noteUrl()}/versions`,
    payload: { requestId, noteUid: NOTE_UID, baseRevision, message },
  });
}

describe("note history and restore", () => {
  let redBytes: Buffer;
  let blueBytes: Buffer;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    redBytes = await fse.readFile(RED_IMAGE);
    blueBytes = await fse.readFile(BLUE_IMAGE);
    await seedNote(redBytes);
    app = Fastify({ logger: false, rewriteUrl: rewriteExplicitMapRequest });
    await registerMapScopeHook(app, TEST_DIR);
    app.decorate("mapService", new MapService(TEST_DIR));
    await app.register(noteRoutes);
    await app.register(historyRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    NoteHistoryScheduler.stopAll();
    await removeDirWithRetry(TEST_DIR);
  });

  it("history list and detail return times accepted by the shared datetime schema", async () => {
    const initial = await readNote();
    const version = await saveVersion(randomUUID(), initial.revision, "时间格式检查");
    assert.equal(version.statusCode, 200, version.body);
    const commit = version.json<{ entry: { commit: string } }>().entry.commit;

    const history = await app.inject({ method: "GET", url: `${noteUrl()}/history?noteUid=${NOTE_UID}` });
    assert.equal(history.statusCode, 200, history.body);
    const page = NoteHistoryPageSchema.parse(history.json());
    assert.equal(page.entries[0]?.time.endsWith("Z"), true);

    const detail = await app.inject({
      method: "GET",
      url: `${noteUrl()}/history/${commit}?noteUid=${NOTE_UID}`,
    });
    assert.equal(detail.statusCode, 200, detail.body);
    const parsed = NoteHistoryDetailSchema.parse(detail.json());
    assert.equal(parsed.time, page.entries[0]?.time);
  });

  it("recovers a legacy offset scheduler state when saving an uploaded image, and keeps history readable", async () => {
    NoteHistoryScheduler.stopAll();
    await fse.outputJson(path.join(mapDir, ".kw-notes", "history-state", "scheduler.json"), {
      lastTimedCommitAt: "2026-12-16T11:38:58+08:00",
      pending: [],
    });
    const initial = await readNote();
    const stageId = randomUUID();
    const stage = await app.inject({
      method: "POST",
      url: `${noteUrl()}/uploads`,
      payload: {
        requestId: stageId,
        noteUid: NOTE_UID,
        fileName: "blue.png",
        mediaType: "image/png",
        base64: blueBytes.toString("base64"),
      },
    });
    assert.equal(stage.statusCode, 201, stage.body);
    const imagePath = stage.json<{ path: string }>().path;
    const saved = await app.inject({
      method: "PUT",
      url: noteUrl(),
      payload: {
        requestId: randomUUID(),
        noteUid: NOTE_UID,
        baseRevision: initial.revision,
        markdown: `${initial.markdown}\n![legacy scheduler image](${imagePath})\n`,
        uploadIds: [stageId],
        retainedMissingPaths: [],
      },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const savedSnapshot = saved.json<{ snapshot: NoteSnapshot }>().snapshot;
    const version = await saveVersion(randomUUID(), savedSnapshot.revision, "legacy scheduler version");
    assert.equal(version.statusCode, 200, version.body);
    const history = await app.inject({ method: "GET", url: `${noteUrl()}/history?noteUid=${NOTE_UID}` });
    assert.equal(history.statusCode, 200, history.body);
    const page = NoteHistoryPageSchema.parse(history.json());
    assert.equal(page.entries[0]?.time.endsWith("Z"), true);
  });

  it("G17/G20 lists only content versions, reads historical images, restores once and rejects stale previews", async () => {
    const initial = await readNote();
    const versionRed = await saveVersion(randomUUID(), initial.revision, "红图初稿");
    assert.equal(versionRed.statusCode, 200, versionRed.body);
    const redCommit = versionRed.json<{ entry: { commit: string } }>().entry.commit;

    const duplicate = await saveVersion(randomUUID(), initial.revision, "重复红图");
    assert.equal(duplicate.statusCode, 200, duplicate.body);
    assert.equal(duplicate.json<{ existing: boolean }>().existing, true);

    const stageId = randomUUID();
    const stage = await app.inject({
      method: "POST",
      url: `${noteUrl()}/uploads`,
      payload: {
        requestId: stageId,
        noteUid: NOTE_UID,
        fileName: "blue.png",
        mediaType: "image/png",
        base64: blueBytes.toString("base64"),
      },
    });
    assert.equal(stage.statusCode, 201, stage.body);
    const stagedPath = stage.json<{ path: string }>().path;

    const blueMarkdown = `## 公式\n\n![蓝图](${stagedPath})\n\n补充了一行。\n`;
    const saved = await app.inject({
      method: "PUT",
      url: noteUrl(),
      payload: {
        requestId: randomUUID(),
        noteUid: NOTE_UID,
        baseRevision: initial.revision,
        markdown: blueMarkdown,
        uploadIds: [stageId],
        retainedMissingPaths: [],
      },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const blueRevision = saved.json<{ snapshot: NoteSnapshot }>().snapshot.revision;
    const versionBlue = await saveVersion(randomUUID(), blueRevision, "蓝图稿");
    assert.equal(versionBlue.statusCode, 200, versionBlue.body);
    const blueCommit = versionBlue.json<{ entry: { commit: string; requestId: string } }>().entry;

    const history = await app.inject({ method: "GET", url: `${noteUrl()}/history?noteUid=${NOTE_UID}` });
    assert.equal(history.statusCode, 200, history.body);
    const page = history.json<NoteHistoryPage>();
    assert.deepEqual(page.entries.map((entry) => entry.commit).slice(0, 2), [blueCommit.commit, redCommit]);
    assert.equal(page.entries[0]?.source, "manual");

    const detailResponse = await app.inject({
      method: "GET",
      url: `${noteUrl()}/history/${redCommit}?noteUid=${NOTE_UID}`,
    });
    assert.equal(detailResponse.statusCode, 200, detailResponse.body);
    const detail = detailResponse.json<NoteHistoryDetail>();
    assert.match(detail.markdown, /红图/);
    assert.equal(detail.assets.length, 1);
    assert.equal(detail.assets[0]?.sha256, sha256(redBytes));
    assert.equal(detail.canRestore, true);

    const redAsset = await app.inject({
      method: "GET",
      url: `${noteUrl()}/assets/${sha256(redBytes)}.png?noteUid=${NOTE_UID}&commit=${redCommit}`,
    });
    assert.equal(redAsset.statusCode, 200, redAsset.body);
    assert.ok(Buffer.from(redAsset.rawPayload).equals(redBytes));

    const previewResponse = await app.inject({
      method: "POST",
      url: `${noteUrl()}/restore`,
      payload: { noteUid: NOTE_UID, commit: redCommit },
    });
    assert.equal(previewResponse.statusCode, 200, previewResponse.body);
    const preview = previewResponse.json<NoteRestorePreview>();
    assert.equal(preview.status, "preview");
    assert.equal(preview.changed, true);
    assert.match(preview.markdown, /红图/);

    const restoreId = randomUUID();
    const applied = await app.inject({
      method: "POST",
      url: `${noteUrl()}/restore`,
      payload: {
        requestId: restoreId,
        noteUid: NOTE_UID,
        baseRevision: blueRevision,
        commit: redCommit,
        previewToken: preview.previewToken,
        message: "恢复红图版本",
      },
    });
    assert.equal(applied.statusCode, 200, applied.body);
    const result = applied.json<NoteRestoreResult>();
    assert.equal(result.status, "applied");
    assert.ok(result.commit);
    assert.match(result.snapshot.markdown, /红图/);
    assert.ok(await fse.readFile(path.join(mapDir, "nodes", NOTE_ID, "note.md"), "utf8").then((text) => text.includes("红图")));

    const afterRestore = await readNote();
    const restoreHistory = await app.inject({ method: "GET", url: `${noteUrl()}/history?noteUid=${NOTE_UID}` });
    const restorePage = restoreHistory.json<NoteHistoryPage>();
    assert.equal(restorePage.entries[0]?.commit, result.commit);
    assert.equal(restorePage.entries[0]?.source, "restore");
    const countAfterRestore = restorePage.entries.length;

    const retry = await app.inject({
      method: "POST",
      url: `${noteUrl()}/restore`,
      payload: {
        requestId: restoreId,
        noteUid: NOTE_UID,
        baseRevision: blueRevision,
        commit: redCommit,
        previewToken: preview.previewToken,
        message: "恢复红图版本",
      },
    });
    assert.equal(retry.statusCode, 200, retry.body);
    assert.equal(retry.json<NoteRestoreResult>().existing, true);
    const afterRetry = await app.inject({ method: "GET", url: `${noteUrl()}/history?noteUid=${NOTE_UID}` });
    assert.equal(afterRetry.json<NoteHistoryPage>().entries.length, countAfterRestore);

    const previewBlue = await app.inject({
      method: "POST",
      url: `${noteUrl()}/restore`,
      payload: { noteUid: NOTE_UID, commit: blueCommit.commit },
    });
    const stalePreview = previewBlue.json<NoteRestorePreview>();
    const changed = await app.inject({
      method: "PUT",
      url: noteUrl(),
      payload: {
        requestId: randomUUID(),
        noteUid: NOTE_UID,
        baseRevision: afterRestore.revision,
        markdown: "## 变化\n",
        uploadIds: [],
        retainedMissingPaths: [],
      },
    });
    assert.equal(changed.statusCode, 200, changed.body);
    const stale = await app.inject({
      method: "POST",
      url: `${noteUrl()}/restore`,
      payload: {
        requestId: randomUUID(),
        noteUid: NOTE_UID,
        baseRevision: afterRestore.revision,
        commit: blueCommit.commit,
        previewToken: stalePreview.previewToken,
        message: "过期恢复",
      },
    });
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json<{ code: string }>().code, "PREVIEW_STALE");
    assert.equal(await fse.readFile(path.join(mapDir, "nodes", NOTE_ID, "note.md"), "utf8"), "## 变化\n");
  });

  it("G21 protects uncommitted note content and restores historical images as bytes on whole-map revert", async () => {
    const initial = await readNote();
    const redVersion = await saveVersion(randomUUID(), initial.revision, "红图初稿");
    assert.equal(redVersion.statusCode, 200, redVersion.body);
    const redCommit = redVersion.json<{ entry: { commit: string } }>().entry.commit;

    const stageId = randomUUID();
    const stage = await app.inject({
      method: "POST",
      url: `${noteUrl()}/uploads`,
      payload: {
        requestId: stageId,
        noteUid: NOTE_UID,
        fileName: "blue.png",
        mediaType: "image/png",
        base64: blueBytes.toString("base64"),
      },
    });
    assert.equal(stage.statusCode, 201, stage.body);
    const bluePath = stage.json<{ path: string }>().path;
    const saved = await app.inject({
      method: "PUT",
      url: noteUrl(),
      payload: {
        requestId: randomUUID(),
        noteUid: NOTE_UID,
        baseRevision: initial.revision,
        markdown: `## 公式\n\n![蓝图](${bluePath})\n`,
        uploadIds: [stageId],
        retainedMissingPaths: [],
      },
    });
    assert.equal(saved.statusCode, 200, saved.body);

    // Simulate an unreferenced image being removed by a later save, then a chat snapshot.
    await fse.remove(path.join(mapDir, "nodes", NOTE_ID, "assets", `${sha256(redBytes)}.png`));
    const gitService = new GitStateService(path.dirname(mapDir));
    await gitService.autoCommit(FIXTURE_MAP_A, "chat: 蓝图与删除红图");

    const uncommitted = await app.inject({
      method: "PUT",
      url: noteUrl(),
      payload: {
        requestId: randomUUID(),
        noteUid: NOTE_UID,
        baseRevision: (await readNote()).revision,
        markdown: "## 未入历史的改动\n",
        uploadIds: [],
        retainedMissingPaths: [],
      },
    });
    assert.equal(uncommitted.statusCode, 200, uncommitted.body);
    const beforeRevert = await readNote();

    const revert = await app.inject({
      method: "POST",
      url: `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/history/revert-to`,
      payload: { commitHash: redCommit, force: true },
    });
    assert.equal(revert.statusCode, 200, revert.body);
    assert.equal(revert.json<{ success: boolean }>().success, true);

    const afterRevert = await readNote();
    assert.match(afterRevert.markdown, /红图/);
    assert.notEqual(afterRevert.revision, beforeRevert.revision);
    assert.ok(
      (await fse.readFile(path.join(mapDir, "nodes", NOTE_ID, "assets", `${sha256(redBytes)}.png`))).equals(redBytes),
    );

    const staleSave = await app.inject({
      method: "PUT",
      url: noteUrl(),
      payload: {
        requestId: randomUUID(),
        noteUid: NOTE_UID,
        baseRevision: beforeRevert.revision,
        markdown: "## 旧请求\n",
        uploadIds: [],
        retainedMissingPaths: [],
      },
    });
    assert.equal(staleSave.statusCode, 409, staleSave.body);

    const history = await app.inject({ method: "GET", url: `${noteUrl()}/history?noteUid=${NOTE_UID}` });
    assert.equal(history.statusCode, 200, history.body);
    const page = history.json<NoteHistoryPage>();
    assert.ok(page.entries.some((entry) => entry.source === "protect"));
  });

  it("G20 finds a note's history by immutable UID after its node id changes", async () => {
    const initial = await readNote();
    const version = await saveVersion(randomUUID(), initial.revision, "改名前的版本");
    assert.equal(version.statusCode, 200, version.body);
    const commit = version.json<{ entry: { commit: string } }>().entry.commit;

    const mapService = new MapService(path.dirname(mapDir));
    await mapService.renameNodeId(FIXTURE_MAP_A, NOTE_ID, "area-notes-renamed");
    const renamedUrl = `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/map/nodes/area-notes-renamed/note`;
    const renamed = await app.inject({ method: "GET", url: `${renamedUrl}?expectedNoteUid=${NOTE_UID}` });
    assert.equal(renamed.statusCode, 200, renamed.body);

    const history = await app.inject({ method: "GET", url: `${renamedUrl}/history?noteUid=${NOTE_UID}` });
    assert.equal(history.statusCode, 200, history.body);
    const page = history.json<NoteHistoryPage>();
    assert.ok(page.entries.some((entry) => entry.commit === commit));

    const detail = await app.inject({
      method: "GET",
      url: `${renamedUrl}/history/${commit}?noteUid=${NOTE_UID}`,
    });
    assert.equal(detail.statusCode, 200, detail.body);
    assert.match(detail.json<NoteHistoryDetail>().markdown, /红图/);
  });

  it("keeps note reads git-free and reconciles the auto-commit schedule only when history is opened", async () => {
    const snapshot = await readNote();
    assert.deepEqual(snapshot.history, { available: false, lastCommit: null, pending: false });
    const statePath = path.join(mapDir, ".kw-notes", "history-state", "scheduler.json");
    assert.equal(await fse.pathExists(statePath), false, "reading a note must not schedule history work");

    const history = await app.inject({ method: "GET", url: `${noteUrl()}/history?noteUid=${NOTE_UID}` });
    assert.equal(history.statusCode, 200, history.body);
    assert.deepEqual(NoteHistoryPageSchema.parse(history.json()).entries, []);
    const scheduler = await fse.readJson(statePath) as { pending: Array<{ noteUid: string }> };
    assert.deepEqual(scheduler.pending.map((entry) => entry.noteUid), [NOTE_UID]);
  });

  it("clears the pending auto-commit entry once a manual version commits the same content", async () => {
    const initial = await readNote();
    const saved = await app.inject({
      method: "PUT",
      url: noteUrl(),
      payload: {
        requestId: randomUUID(),
        noteUid: NOTE_UID,
        baseRevision: initial.revision,
        markdown: "## 手动版本前的草稿\n\n正文\n",
        uploadIds: [],
        retainedMissingPaths: [],
      },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const savedSnapshot = saved.json<{ snapshot: NoteSnapshot }>().snapshot;
    const statePath = path.join(mapDir, ".kw-notes", "history-state", "scheduler.json");
    const before = await fse.readJson(statePath) as { pending: Array<{ noteUid: string }> };
    assert.deepEqual(before.pending.map((entry) => entry.noteUid), [NOTE_UID], "saving records a pending auto-commit");

    const version = await saveVersion(randomUUID(), savedSnapshot.revision, "手动保存版本");
    assert.equal(version.statusCode, 200, version.body);
    const after = await fse.readJson(statePath) as { pending: Array<{ noteUid: string }> };
    assert.equal(after.pending.some((entry) => entry.noteUid === NOTE_UID), false, "manual commit clears the stale pending entry");
  });

  it("clears the pending auto-commit entry after a restore commit", async () => {
    const initial = await readNote();
    const versionRed = await saveVersion(randomUUID(), initial.revision, "红图基线");
    assert.equal(versionRed.statusCode, 200, versionRed.body);
    const redCommit = versionRed.json<{ entry: { commit: string } }>().entry.commit;

    const edited = await app.inject({
      method: "PUT",
      url: noteUrl(),
      payload: {
        requestId: randomUUID(),
        noteUid: NOTE_UID,
        baseRevision: initial.revision,
        markdown: "## 未提交的改动\n\n正文\n",
        uploadIds: [],
        retainedMissingPaths: [],
      },
    });
    assert.equal(edited.statusCode, 200, edited.body);
    const editedRevision = edited.json<{ snapshot: NoteSnapshot }>().snapshot.revision;
    const statePath = path.join(mapDir, ".kw-notes", "history-state", "scheduler.json");
    const before = await fse.readJson(statePath) as { pending: Array<{ noteUid: string }> };
    assert.equal(before.pending.some((entry) => entry.noteUid === NOTE_UID), true);

    const previewResponse = await app.inject({
      method: "POST",
      url: `${noteUrl()}/restore`,
      payload: { noteUid: NOTE_UID, commit: redCommit },
    });
    assert.equal(previewResponse.statusCode, 200, previewResponse.body);
    const preview = previewResponse.json<NoteRestorePreview>();
    const applied = await app.inject({
      method: "POST",
      url: `${noteUrl()}/restore`,
      payload: {
        requestId: randomUUID(),
        noteUid: NOTE_UID,
        baseRevision: editedRevision,
        commit: redCommit,
        previewToken: preview.previewToken,
        message: "恢复红图基线",
      },
    });
    assert.equal(applied.statusCode, 200, applied.body);
    const after = await fse.readJson(statePath) as { pending: Array<{ noteUid: string }> };
    assert.equal(after.pending.some((entry) => entry.noteUid === NOTE_UID), false, "restore commit clears the pending entry");
  });
});
