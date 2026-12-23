import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fse from "fs-extra";
import Fastify, { type FastifyInstance } from "fastify";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type {
  NoteHistoryPage,
  NoteProposal,
  NoteProposalApplyResult,
  NoteSnapshot,
} from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../_test-utils.js";
import { GitStateService } from "../git-state-service.js";
import { MapService } from "../map-service.js";
import { NoteAssets } from "./note-assets.js";
import { NoteService, NoteServiceError } from "./note-service.js";
import { NoteStore } from "./note-store.js";
import { createTwoMapsV1, FIXTURE_MAP_A, FIXTURE_USER } from "../../test-cases/_fixtures/multi-map/fixtures.js";
import { noteRoutes } from "../../routes/note-routes.js";
import { registerMapScopeHook, rewriteExplicitMapRequest } from "../../routes/request-scope.js";

const TEST_DIR = path.join(process.cwd(), "data-test-note-proposals-isolated");
const NOTE_ID = "area-notes";
const NOTE_UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
const RED_IMAGE = new URL("../../../../frontend/e2e/fixtures/notes/math/assets/triangle.png", import.meta.url);

let mapDir = "";
let app: FastifyInstance;
let noteService: NoteService;

function noteUrl(): string {
  return `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/map/nodes/${NOTE_ID}/note`;
}

function baseScope() {
  return { userId: FIXTURE_USER, mapId: FIXTURE_MAP_A };
}

function makeNoteService(mapsDir: string): NoteService {
  return new NoteService({
    mapService: new MapService(mapsDir),
    gitService: new GitStateService(mapsDir),
    store: new NoteStore(mapsDir, FIXTURE_MAP_A, baseScope()),
    assets: new NoteAssets({ dataDir: mapsDir, dirKey: FIXTURE_MAP_A, scope: baseScope() }),
    dirKey: FIXTURE_MAP_A,
    mapDir,
    scope: baseScope(),
    canWrite: true,
  });
}

async function readNote(): Promise<NoteSnapshot> {
  const response = await app.inject({ method: "GET", url: `${noteUrl()}?expectedNoteUid=${NOTE_UID}` });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<NoteSnapshot>();
}

async function saveMarkdown(baseRevision: string, markdown: string): Promise<NoteSnapshot> {
  const response = await app.inject({
    method: "PUT",
    url: noteUrl(),
    payload: {
      requestId: randomUUID(),
      noteUid: NOTE_UID,
      baseRevision,
      markdown,
      uploadIds: [],
      retainedMissingPaths: [],
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ snapshot: NoteSnapshot }>().snapshot;
}

async function readyProposal(baseRevision: string, proposedMarkdown: string): Promise<NoteProposal> {
  const proposal = await noteService.createChangeProposal({
    nodeId: NOTE_ID,
    noteUid: NOTE_UID,
    baseRevision,
    proposedMarkdown,
    summary: "补全公式",
  });
  return noteService.markProposalReady(proposal.proposalId);
}

async function applyProposal(proposalId: string, payload: Record<string, unknown>) {
  return app.inject({
    method: "POST",
    url: `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/map/notes/proposals/${proposalId}/apply`,
    payload,
  });
}

async function seedNote(markdown: string): Promise<void> {
  const fixture = await createTwoMapsV1(TEST_DIR);
  mapDir = fixture.mapA.dir;
  const mapService = new MapService(path.dirname(mapDir));
  await mapService.addNoteNode(FIXTURE_MAP_A, "root", {
    id: NOTE_ID,
    label: "面积课笔记",
    node_type: "page:note",
    note_uid: NOTE_UID,
  });
  await fse.outputFile(path.join(mapDir, "nodes", NOTE_ID, "note.md"), markdown);
}

describe("note proposals (AI change suggestions)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  afterEach(async () => {
    if (app) await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  async function setup(markdown: string): Promise<void> {
    await seedNote(markdown);
    const mapsDir = path.dirname(mapDir);
    app = Fastify({ logger: false, rewriteUrl: rewriteExplicitMapRequest });
    await registerMapScopeHook(app, TEST_DIR);
    app.decorate("mapService", new MapService(TEST_DIR));
    await app.register(noteRoutes);
    await app.ready();
    noteService = makeNoteService(mapsDir);
  }

  it("applies a clean AI proposal once, creates one AI history version, and returns the same receipt on retry", async () => {
    await setup("## 公式\n\n底乘高\n");
    const base = await readNote();
    const proposal = await readyProposal(base.revision, "## 公式\n\n底 × 高 ÷ 2\n");
    assert.equal(proposal.status, "ready");
    assert.equal(proposal.changeCount, 1);

    const requestId = randomUUID();
    const payload = { requestId, noteUid: NOTE_UID, baseRevision: base.revision };
    const applied = await applyProposal(proposal.proposalId, payload);
    assert.equal(applied.statusCode, 200, applied.body);
    const result = applied.json<NoteProposalApplyResult>();
    assert.equal(result.status, "applied");
    if (result.status !== "applied") return;
    assert.ok(result.commit);
    assert.ok(result.beforeCommit);
    assert.equal(result.existing, false);

    const after = await readNote();
    assert.equal(after.markdown, "## 公式\n\n底 × 高 ÷ 2\n");
    assert.notEqual(after.revision, base.revision);

    const history = await app.inject({ method: "GET", url: `${noteUrl()}/history?noteUid=${NOTE_UID}` });
    assert.equal(history.statusCode, 200, history.body);
    const page = history.json<NoteHistoryPage>();
    assert.equal(page.entries[0]?.source, "ai");
    assert.equal(page.entries[0]?.summary, "AI 修改 · 面积课笔记 · 1 处");

    const countBeforeRetry = page.entries.length;
    const retry = await applyProposal(proposal.proposalId, payload);
    assert.equal(retry.statusCode, 200, retry.body);
    const retryResult = retry.json<NoteProposalApplyResult>();
    assert.equal(retryResult.status, "applied");
    assert.equal(retryResult.existing, true);
    const historyAfter = await app.inject({ method: "GET", url: `${noteUrl()}/history?noteUid=${NOTE_UID}` });
    assert.equal(historyAfter.json<NoteHistoryPage>().entries.length, countBeforeRetry);
    const stored = await noteService.getProposal(proposal.proposalId);
    assert.equal(stored.status, "applied");
  });

  it("merges independent local edits before applying the proposal", async () => {
    await setup("## 公式\n\n底乘高\n");
    const base = await readNote();
    const proposal = await readyProposal(base.revision, "## 公式\n\n底 × 高 ÷ 2\n");
    const userEdited = await saveMarkdown(base.revision, "## 公式\n\n底乘高\n\n例题：底 8，高 3\n");

    const applied = await applyProposal(proposal.proposalId, {
      requestId: randomUUID(),
      noteUid: NOTE_UID,
      baseRevision: userEdited.revision,
    });
    assert.equal(applied.statusCode, 200, applied.body);
    const result = applied.json<NoteProposalApplyResult>();
    assert.equal(result.status, "applied");
    const after = await readNote();
    assert.equal(after.markdown, "## 公式\n\n底 × 高 ÷ 2\n\n例题：底 8，高 3\n");
  });

  it("returns a conflict preview and only applies after the explicit resolution", async () => {
    await setup("A\nB\nC\n");
    const base = await readNote();
    const proposal = await readyProposal(base.revision, "A\nB ai\nC\n");
    const userEdited = await saveMarkdown(base.revision, "A\nB user\nC\n");

    const first = await applyProposal(proposal.proposalId, {
      requestId: randomUUID(),
      noteUid: NOTE_UID,
      baseRevision: userEdited.revision,
    });
    assert.equal(first.statusCode, 200, first.body);
    const preview = first.json<NoteProposalApplyResult>();
    assert.equal(preview.status, "needs_review");
    if (preview.status !== "needs_review") return;
    assert.equal(preview.conflicts.length, 1);
    assert.equal(preview.conflicts[0]?.current, "B user");
    assert.equal(preview.conflicts[0]?.proposed, "B ai");
    assert.equal(await fse.readFile(path.join(mapDir, "nodes", NOTE_ID, "note.md"), "utf8"), "A\nB user\nC\n");
    const stored = await noteService.getProposal(proposal.proposalId);
    assert.equal(stored.status, "needs_review");
    assert.equal(stored.conflicts?.length, 1);
    assert.equal(stored.conflicts?.[0]?.current, "B user");
    assert.equal(stored.conflicts?.[0]?.proposed, "B ai");
    assert.equal(stored.previewToken, preview.previewToken);
    assert.equal(stored.previewRevision, userEdited.revision);

    const confirmed = await applyProposal(proposal.proposalId, {
      requestId: randomUUID(),
      noteUid: NOTE_UID,
      baseRevision: userEdited.revision,
      previewToken: preview.previewToken,
      resolutions: { [preview.conflicts[0]!.id]: { choice: "take_proposal" } },
    });
    assert.equal(confirmed.statusCode, 200, confirmed.body);
    assert.equal(confirmed.json<NoteProposalApplyResult>().status, "applied");
    assert.equal(await fse.readFile(path.join(mapDir, "nodes", NOTE_ID, "note.md"), "utf8"), "A\nB ai\nC\n");
  });

  it("registers a create proposal without creating a node and rejects invalid parent or title", async () => {
    await setup("A\n");
    const mapPath = path.join(mapDir, "map.json");
    const before = await fse.readJson(mapPath);
    const proposal = await noteService.createNewNoteProposal({
      parentId: "root",
      title: "新笔记",
      markdown: "## 新笔记\n\n正文\n",
      requestId: randomUUID(),
      summary: "新建笔记",
    });
    assert.equal(proposal.kind, "create");
    assert.equal(proposal.status, "pending");
    assert.equal(proposal.title, "新笔记");
    assert.equal(proposal.parentId, "root");
    assert.equal(proposal.parentLabel, "数学");
    assert.equal(proposal.baseRevision, null);
    assert.equal(proposal.target, undefined);
    assert.equal(proposal.changeCount, 1);

    const stored = await noteService.getProposal(proposal.proposalId);
    assert.equal(stored.title, "新笔记");
    assert.equal(stored.parentId, "root");
    assert.equal(stored.parentLabel, "数学");

    await assert.rejects(
      noteService.createNewNoteProposal({
        parentId: "root",
        title: "函数",
        markdown: "重复标题",
        requestId: randomUUID(),
      }),
      (error: unknown) => (
        error instanceof NoteServiceError
        && error.code === "DUPLICATE_LABEL"
        && error.details.suggestedLabel === "函数（2）"
      ),
    );
    await assert.rejects(
      noteService.createNewNoteProposal({
        parentId: "root",
        title: "空正文",
        markdown: " \n",
        requestId: randomUUID(),
      }),
      (error: unknown) => error instanceof NoteServiceError && error.code === "INVALID_NOTE",
    );
    await assert.rejects(
      noteService.createNewNoteProposal({
        parentId: "missing-parent",
        title: "父级不存在",
        markdown: "正文",
        requestId: randomUUID(),
      }),
      (error: unknown) => error instanceof NoteServiceError && error.code === "NOTE_NOT_FOUND",
    );
    assert.deepEqual(await fse.readJson(mapPath), before);
  });

  it("applies a create proposal once, creates the note with content, and returns its target on retry", async () => {
    await setup("A\n");
    const mapService = new MapService(path.dirname(mapDir));
    const beforeMap = await mapService.readFullMap(FIXTURE_MAP_A);
    const proposal = await noteService.createNewNoteProposal({
      parentId: "root",
      title: "AI 新建笔记",
      markdown: "## AI 新建笔记\n\n正文\n",
      requestId: randomUUID(),
    });
    await noteService.markProposalReady(proposal.proposalId);
    const requestId = randomUUID();
    const first = await applyProposal(proposal.proposalId, { requestId });
    assert.equal(first.statusCode, 200, first.body);
    const result = first.json<NoteProposalApplyResult>();
    assert.equal(result.status, "applied");
    if (result.status !== "applied") return;
    assert.ok(result.commit);
    assert.ok(result.nodeId);
    assert.ok(result.noteUid);
    if (!result.nodeId || !result.noteUid) return;

    const created = await noteService.readNote(result.nodeId, result.noteUid);
    assert.equal(created.label, "AI 新建笔记");
    assert.equal(created.markdown, "## AI 新建笔记\n\n正文\n");
    const afterMap = await mapService.readFullMap(FIXTURE_MAP_A);
    assert.equal(Object.keys(afterMap.nodes).length, Object.keys(beforeMap.nodes).length + 1);
    assert.equal(afterMap.nodes[result.nodeId]?.node_type, "page:note");
    assert.equal(afterMap.nodes[result.nodeId]?.label, "AI 新建笔记");
    const stored = await noteService.getProposal(proposal.proposalId);
    assert.equal(stored.status, "applied");
    assert.equal(stored.target?.nodeId, result.nodeId);
    assert.equal(stored.target?.noteUid, result.noteUid);

    const retry = await applyProposal(proposal.proposalId, { requestId });
    assert.equal(retry.statusCode, 200, retry.body);
    const retried = retry.json<NoteProposalApplyResult>();
    assert.equal(retried.status, "applied");
    if (retried.status === "applied") {
      assert.equal(retried.nodeId, result.nodeId);
      assert.equal(retried.noteUid, result.noteUid);
      assert.equal(retried.commit, result.commit);
    }
    assert.equal(
      Object.keys((await mapService.readFullMap(FIXTURE_MAP_A)).nodes).length,
      Object.keys(beforeMap.nodes).length + 1,
    );
  });

  it("copies an approved chat image into a created note and records it as a real asset", async () => {
    await setup("A\n");
    const imageBytes = await fse.readFile(RED_IMAGE);
    const imageId = "att_test_chat_image";
    const attachmentDir = path.join(mapDir, "attachments");
    await fse.ensureDir(attachmentDir);
    await fse.writeFile(path.join(attachmentDir, `${imageId}.png`), imageBytes);
    const proposal = await noteService.createNewNoteProposal({
      parentId: "root",
      title: "AI 带图笔记",
      markdown: "## 带图笔记\n\n正文\n",
      requestId: randomUUID(),
      chatImages: [{
        image: {
          id: imageId,
          mediaType: "image/png",
          bytes: imageBytes.byteLength,
          name: "red triangle",
        },
      }],
    });
    await noteService.markProposalReady(proposal.proposalId);
    const response = await applyProposal(proposal.proposalId, { requestId: randomUUID() });
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json<NoteProposalApplyResult>();
    assert.equal(result.status, "applied");
    if (result.status !== "applied" || !result.nodeId || !result.noteUid) return;
    const snapshot = await noteService.readNote(result.nodeId, result.noteUid);
    const sha256 = createHash("sha256").update(imageBytes).digest("hex");
    assert.match(
      snapshot.markdown,
      new RegExp(`!\\[red triangle\\]\\(\\./assets/${sha256}\\.png\\)`),
    );
    assert.equal(snapshot.assets.length, 1);
    assert.equal(snapshot.assets[0]?.sha256, sha256);
    assert.equal(snapshot.assets[0]?.missing, false);
    assert.deepEqual(
      await fse.readFile(path.join(mapDir, "nodes", result.nodeId, "assets", `${sha256}.png`)),
      imageBytes,
    );
  });

  it("invalidates a create proposal when its original parent identity changed", async () => {
    await setup("A\n");
    const proposal = await noteService.createNewNoteProposal({
      parentId: "function",
      title: "函数补充笔记",
      markdown: "## 函数补充笔记\n\n正文\n",
      requestId: randomUUID(),
    });
    await noteService.markProposalReady(proposal.proposalId);
    const mapService = new MapService(path.dirname(mapDir));
    await mapService.renameNodeLabel(FIXTURE_MAP_A, "function", "函数（已改名）");
    const response = await applyProposal(proposal.proposalId, { requestId: randomUUID() });
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json<{ code?: string }>().code, "NOTE_IDENTITY_CHANGED");
    assert.equal((await noteService.getProposal(proposal.proposalId)).status, "invalid");
  });

  it("still requires noteUid and baseRevision when applying an existing-note change", async () => {
    await setup("A\n");
    const base = await readNote();
    const proposal = await readyProposal(base.revision, "B\n");
    const response = await applyProposal(proposal.proposalId, { requestId: randomUUID() });
    assert.equal(response.statusCode, 400, response.body);
    assert.equal(response.json<{ code?: string }>().code, "INVALID_NOTE");
  });

  it("rejects stale base revisions, pending/dismissed proposals, and unprovided images", async () => {
    await setup("## 公式\n\n底乘高\n");
    const base = await readNote();
    await assert.rejects(
      noteService.createChangeProposal({
        nodeId: NOTE_ID,
        noteUid: NOTE_UID,
        baseRevision: "sha256:stale",
        proposedMarkdown: "changed\n",
      }),
      (error: unknown) => error instanceof NoteServiceError && error.code === "NOTE_CONFLICT",
    );
    const pending = await noteService.createChangeProposal({
      nodeId: NOTE_ID,
      noteUid: NOTE_UID,
      baseRevision: base.revision,
      proposedMarkdown: "## 公式\n\n底 × 高 ÷ 2\n",
    });
    const pendingApply = await applyProposal(pending.proposalId, {
      requestId: randomUUID(),
      noteUid: NOTE_UID,
      baseRevision: base.revision,
    });
    assert.equal(pendingApply.statusCode, 409, pendingApply.body);

    const redBytes = await fse.readFile(RED_IMAGE);
    const { createHash } = await import("node:crypto");
    const redHash = createHash("sha256").update(redBytes).digest("hex");
    await fse.outputFile(path.join(mapDir, "nodes", NOTE_ID, "assets", `${redHash}.png`), redBytes);
    await assert.rejects(
      noteService.createChangeProposal({
        nodeId: NOTE_ID,
        noteUid: NOTE_UID,
        baseRevision: base.revision,
        proposedMarkdown: `## 公式\n\n![新图](./assets/${redHash}.png)\n`,
      }),
      (error: unknown) => error instanceof NoteServiceError && error.code === "NOTE_CONFLICT",
    );

    await noteService.markProposalReady(pending.proposalId);
    await noteService.dismissProposal(pending.proposalId);
    const dismissedApply = await applyProposal(pending.proposalId, {
      requestId: randomUUID(),
      noteUid: NOTE_UID,
      baseRevision: base.revision,
    });
    assert.equal(dismissedApply.statusCode, 409, dismissedApply.body);
  });

  it("applies a direct AI edit with an AI Git version and leaves no proposal behind", async () => {
    await setup("## 公式\n\n底乘高\n");
    const base = await readNote();
    const edited = await noteService.applyAiEdit({
      requestId: randomUUID(),
      nodeId: NOTE_ID,
      noteUid: NOTE_UID,
      baseRevision: base.revision,
      proposedMarkdown: "## 公式\n\n底 × 高 ÷ 2\n",
      summary: "直接修改",
    });
    assert.notEqual(edited.revision, base.revision);
    assert.equal(edited.changeCount, 1);
    assert.equal(edited.snapshot.markdown, "## 公式\n\n底 × 高 ÷ 2\n");
    assert.equal(edited.commit.length > 0, true);
    const history = await noteService.listHistory(NOTE_ID, NOTE_UID);
    assert.equal(history.entries[0]?.source, "ai");
    assert.equal(history.entries[0]?.summary, "AI 修改 · 面积课笔记 · 1 处");
    const proposalDir = path.join(mapDir, ".kw-notes", "proposals");
    const files = (await fse.pathExists(proposalDir))
      ? (await fse.readdir(proposalDir)).filter((name) => name.endsWith(".json"))
      : [];
    assert.deepEqual(files, []);

    await assert.rejects(
      noteService.applyAiEdit({
        requestId: randomUUID(),
        nodeId: NOTE_ID,
        noteUid: NOTE_UID,
        baseRevision: base.revision,
        proposedMarkdown: "stale write\n",
        summary: "过期修改",
      }),
      (error: unknown) => error instanceof NoteServiceError && error.code === "NOTE_CONFLICT",
    );
  });

  it("creates a note directly with an AI Git version and leaves no proposal behind", async () => {
    await setup("## 公式\n\n底乘高\n");
    const created = await noteService.applyAiCreate({
      requestId: randomUUID(),
      parentId: "root",
      title: "新笔记",
      markdown: "## 新笔记\n\n正文\n",
      summary: "测试创建",
    });
    assert.equal(created.label, "新笔记");
    assert.equal(created.snapshot.markdown, "## 新笔记\n\n正文\n");
    assert.equal(created.commit.length > 0, true);
    const history = await noteService.listHistory(created.nodeId, created.noteUid);
    assert.equal(history.entries[0]?.source, "ai");
    assert.equal(history.entries[0]?.summary, "AI 新建 · 新笔记");
    const proposalDir = path.join(mapDir, ".kw-notes", "proposals");
    const files = (await fse.pathExists(proposalDir))
      ? (await fse.readdir(proposalDir)).filter((name) => name.endsWith(".json"))
      : [];
    assert.deepEqual(files, []);
  });
});
