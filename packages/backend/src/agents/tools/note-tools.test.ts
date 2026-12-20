import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fse from "fs-extra";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { NoteChatTarget, NoteSnapshot } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../_test-utils.js";
import { GitStateService } from "../../services/git-state-service.js";
import { MapService } from "../../services/map-service.js";
import { NoteAssets } from "../../services/notes/note-assets.js";
import { NoteService } from "../../services/notes/note-service.js";
import { NoteStore } from "../../services/notes/note-store.js";
import { createNoteTurnReadState, type NoteToolWiring, type ToolContext } from "./context.js";
import { makeNoteTools, NOTE_TOOL_PROMPT_RULES } from "./note-tools.js";
import { createTwoMapsV1, FIXTURE_MAP_A, FIXTURE_USER } from "../../test-cases/_fixtures/multi-map/fixtures.js";
import type { ChatImage } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-note-tools-isolated");
const NOTE_ID = "area-notes";
const NOTE_UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
const RED_IMAGE = new URL("../../../../frontend/e2e/fixtures/notes/math/assets/triangle.png", import.meta.url);

let mapDir = "";
let mapsDir = "";
let noteService: NoteService;
let mapService: MapService;

function baseScope() {
  return { userId: FIXTURE_USER, mapId: FIXTURE_MAP_A };
}

function target(overrides: Partial<NoteChatTarget> = {}): NoteChatTarget {
  return {
    kind: "existing",
    nodeId: NOTE_ID,
    noteUid: NOTE_UID,
    revision: "unset",
    source: "selection",
    intent: "replace-selection",
    readOnly: false,
    requestId: "00000000-0000-4000-8000-000000000001",
    ...overrides,
  };
}

function toolsFor(
  noteTarget: NoteChatTarget | null,
  sessionId = "session-note-tools",
  chatImages?: readonly ChatImage[],
  requestId = noteTarget?.requestId ?? "00000000-0000-4000-8000-000000000099",
) {
  const wiring: NoteToolWiring = {
    service: noteService,
    target: noteTarget,
    requestId,
    sessionId,
    ...(chatImages ? { chatImages } : {}),
    readState: createNoteTurnReadState(),
    createdProposalIds: [],
  };
  const ctx: ToolContext = {
    userId: FIXTURE_USER,
    dataDir: mapsDir,
    mapService,
    noteTools: wiring,
  };
  return { tools: makeNoteTools(ctx), wiring };
}

async function readSnapshot(): Promise<NoteSnapshot> {
  return noteService.readNote(NOTE_ID, NOTE_UID);
}

async function propose(tools: ReturnType<typeof toolsFor>["tools"], args: Record<string, unknown>) {
  return tools.propose_note_change!.execute(args);
}

describe("Note tools: read_note / propose_note_change / propose_note_create", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    const fixture = await createTwoMapsV1(TEST_DIR);
    mapDir = fixture.mapA.dir;
    mapsDir = path.dirname(mapDir);
    mapService = new MapService(mapsDir);
    await mapService.addNoteNode(FIXTURE_MAP_A, "root", {
      id: NOTE_ID,
      label: "面积课笔记",
      node_type: "page:note",
      note_uid: NOTE_UID,
    });
    noteService = new NoteService({
      mapService,
      gitService: new GitStateService(mapsDir),
      store: new NoteStore(mapsDir, FIXTURE_MAP_A, baseScope()),
      assets: new NoteAssets({ dataDir: mapsDir, dirKey: FIXTURE_MAP_A, scope: baseScope() }),
      dirKey: FIXTURE_MAP_A,
      mapDir,
      scope: baseScope(),
      canWrite: true,
    });
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  async function seed(markdown: string): Promise<NoteSnapshot> {
    await fse.outputFile(path.join(mapDir, "nodes", NOTE_ID, "note.md"), markdown);
    return readSnapshot();
  }

  it("reads the bound selection and replaces only that range, leaving identical code text untouched", async () => {
    const markdown = "## 公式\n\n原文甲：底乘高\n\n```\n底乘高\n```\n";
    const snapshot = await seed(markdown);
    const from = markdown.indexOf("底乘高");
    const to = from + "底乘高".length;
    const { tools, wiring } = toolsFor(target({ revision: snapshot.revision, selection: { from, to } }));

    const read = await tools.read_note!.execute({});
    assert.equal(read.success, true, JSON.stringify(read));
    const readData = read.data as {
      revision: string; markdown: string; selection: { rangeId: string; text: string }; fullRead: boolean; ranges: Array<{ id: string }>;
    };
    assert.equal(readData.revision, snapshot.revision);
    assert.equal(readData.markdown, markdown);
    assert.equal(readData.selection.text, "底乘高");
    assert.equal(readData.selection.rangeId, "s1");
    assert.equal(readData.fullRead, true);
    assert.deepEqual(readData.ranges.map((range) => range.id).sort(), ["d1", "s1"]);

    const proposed = await propose(tools, {
      baseRevision: snapshot.revision,
      mode: "replace-selection",
      edits: [{ rangeId: "s1", markdown: "底 × 高 ÷ 2" }],
      summary: "补全公式",
    });
    assert.equal(proposed.success, true, JSON.stringify(proposed));
    const proposalRef = (proposed.data as { noteProposal: { proposalId: string; kind: string; changeCount: number } }).noteProposal;
    assert.equal(proposalRef.kind, "change");
    assert.equal(proposalRef.changeCount, 1);
    assert.equal(wiring.readState.baseRevision, snapshot.revision);

    const pending = await noteService.getProposal(proposalRef.proposalId);
    assert.equal(pending.status, "pending");
    const stored = await fse.readJson(
      path.join(mapDir, ".kw-notes", "proposals", `${proposalRef.proposalId}.json`),
    ) as { source?: { sessionId?: string; requestId?: string } };
    assert.deepEqual(stored.source, {
      sessionId: "session-note-tools",
      requestId: "00000000-0000-4000-8000-000000000001",
    });
    await noteService.markProposalReady(proposalRef.proposalId);
    const applied = await noteService.applyProposal(proposalRef.proposalId, {
      requestId: randomUUID(),
      noteUid: NOTE_UID,
      baseRevision: snapshot.revision,
    });
    assert.equal(applied.status, "applied", JSON.stringify(applied));
    const expected = markdown.replace("原文甲：底乘高", "原文甲：底 × 高 ÷ 2");
    assert.equal(await fse.readFile(path.join(mapDir, "nodes", NOTE_ID, "note.md"), "utf8"), expected);
    assert.match(expected, /```\n底乘高\n```/);
  });

  it("requires a prior read, the exact read revision, and real range IDs", async () => {
    const snapshot = await seed("A\nB\nC\n");
    const { tools, wiring } = toolsFor(target({ revision: snapshot.revision, selection: { from: 0, to: 1 } }));
    const beforeRead = await propose(tools, {
      baseRevision: snapshot.revision,
      mode: "replace-selection",
      edits: [{ rangeId: "s1", markdown: "X" }],
    });
    assert.equal(beforeRead.success, false);
    assert.match(beforeRead.display ?? "", /read_note/);

    await tools.read_note!.execute({});
    const wrongRevision = await propose(tools, {
      baseRevision: "sha256:not-the-read-revision",
      mode: "replace-selection",
      edits: [{ rangeId: "s1", markdown: "X" }],
    });
    assert.equal(wrongRevision.success, false);
    assert.match(wrongRevision.display ?? "", /baseRevision/);

    const forgedRange = await propose(tools, {
      baseRevision: snapshot.revision,
      mode: "replace-ranges",
      edits: [{ rangeId: "r999", markdown: "X" }],
    });
    assert.equal(forgedRange.success, false);
    assert.match(forgedRange.display ?? "", /rangeId/);

    const overlapping = await propose(tools, {
      baseRevision: snapshot.revision,
      mode: "replace-ranges",
      edits: [{ rangeId: "s1", markdown: "Y" }, { rangeId: "d1", markdown: "Z" }],
    });
    assert.equal(overlapping.success, false);
    assert.match(overlapping.display ?? "", /重叠/);
    assert.equal(wiring.readState.ranges.has("s1"), true);
  });

  it("reads segments, only enables the full-document range after complete coverage, and gates rewrite by intent", async () => {
    const markdown = "0123456789\n";
    const snapshot = await seed(markdown);
    const rewriteTarget = target({ revision: snapshot.revision, intent: "rewrite", source: "page" });
    delete rewriteTarget.selection;

    const rewriteTools = toolsFor(rewriteTarget);
    const partial = await rewriteTools.tools.read_note!.execute({ from: 0, to: 4 });
    assert.equal((partial.data as { fullRead: boolean }).fullRead, false);
    const gated = await propose(rewriteTools.tools, {
      baseRevision: snapshot.revision,
      mode: "rewrite",
      markdown: "full replacement\n",
    });
    assert.equal(gated.success, false);
    assert.match(gated.display ?? "", /read_note|完整稿/);

    const rest = await rewriteTools.tools.read_note!.execute({ from: 4 });
    assert.equal((rest.data as { fullRead: boolean }).fullRead, true);
    const rewritten = await propose(rewriteTools.tools, {
      baseRevision: snapshot.revision,
      mode: "rewrite",
      markdown: "full replacement\n",
    });
    assert.equal(rewritten.success, true, JSON.stringify(rewritten));

    const noIntent = toolsFor(target({ revision: snapshot.revision }));
    if (noIntent.wiring.target) delete noIntent.wiring.target.selection;
    await noIntent.tools.read_note!.execute({});
    const unauthorized = await propose(noIntent.tools, {
      baseRevision: snapshot.revision,
      mode: "rewrite",
      markdown: "another\n",
    });
    assert.equal(unauthorized.success, false);
    assert.match(unauthorized.display ?? "", /授权|整篇/);
  });

  it("rejects proposals for a read-only target while still allowing reads", async () => {
    const snapshot = await seed("A\nB\nC\n");
    const { tools } = toolsFor(target({ revision: snapshot.revision, readOnly: true, selection: { from: 0, to: 1 } }));
    const read = await tools.read_note!.execute({});
    assert.equal(read.success, true);
    assert.equal((read.data as { readOnly: boolean }).readOnly, true);
    const proposed = await propose(tools, {
      baseRevision: snapshot.revision,
      mode: "replace-selection",
      edits: [{ rangeId: "s1", markdown: "X" }],
    });
    assert.equal(proposed.success, false);
    assert.match(proposed.display ?? "", /只读/);
  });

  it("rejects a selection boundary inside a surrogate pair and an out-of-range selection", async () => {
    const markdown = "A😀B\n";
    const snapshot = await seed(markdown);
    const insidePair = { from: 2, to: 3 };
    const split = toolsFor(target({ revision: snapshot.revision, selection: insidePair }));
    const splitRead = await split.tools.read_note!.execute({});
    assert.equal(splitRead.success, false);
    assert.match(splitRead.display ?? "", /代理对/);

    const outOfRange = toolsFor(target({ revision: snapshot.revision, selection: { from: 0, to: 99 } }));
    const readOutOfRange = await outOfRange.tools.read_note!.execute({});
    assert.equal(readOutOfRange.success, false);
    assert.match(readOutOfRange.display ?? "", /超出/);
  });

  it("registers propose_note_create for new targets without creating a node", async () => {
    const newTarget: NoteChatTarget = {
      kind: "new",
      parentId: "root",
      source: "reply",
      intent: "create",
      readOnly: false,
      requestId: "00000000-0000-4000-8000-000000000002",
    };
    const before = await mapService.readFullMap(FIXTURE_MAP_A);
    const { tools, wiring } = toolsFor(newTarget);
    assert.equal(tools.read_note, undefined);
    assert.equal(tools.propose_note_change, undefined);
    assert.ok(tools.propose_note_create);

    const existing = toolsFor(target());
    assert.ok(existing.tools.read_note);
    assert.ok(existing.tools.propose_note_change);
    assert.ok(existing.tools.propose_note_create, "existing targets can still create a separate new note");

    const created = await tools.propose_note_create!.execute({
      title: "新建笔记",
      markdown: "## 新建笔记\n\n正文\n",
      summary: "新建",
    });
    assert.equal(created.success, true, JSON.stringify(created));
    const proposalRef = (created.data as {
      noteProposal: { proposalId: string; kind: string; changeCount: number };
    }).noteProposal;
    assert.equal(proposalRef.kind, "create");
    assert.equal(proposalRef.changeCount, 1);
    assert.deepEqual(wiring.createdProposalIds, [proposalRef.proposalId]);

    const proposal = await noteService.getProposal(proposalRef.proposalId);
    assert.equal(proposal.status, "pending");
    assert.equal(proposal.title, "新建笔记");
    assert.equal(proposal.parentId, "root");
    assert.equal(proposal.parentLabel, "数学");
    assert.equal(proposal.target, undefined);
    const stored = await fse.readJson(
      path.join(mapDir, ".kw-notes", "proposals", `${proposalRef.proposalId}.json`),
    ) as {
      source?: { sessionId?: string; requestId?: string };
      proposedMarkdown?: string;
    };
    assert.equal(stored.proposedMarkdown, "## 新建笔记\n\n正文\n");
    assert.deepEqual(stored.source, {
      sessionId: "session-note-tools",
      requestId: newTarget.requestId,
    });

    const duplicate = await tools.propose_note_create!.execute({
      title: "函数",
      markdown: "重复标题",
    });
    assert.equal(duplicate.success, false);
    assert.deepEqual(await mapService.readFullMap(FIXTURE_MAP_A), before);
  });

  it("lets the agent choose parent_id when no note target is bound", async () => {
    const { tools, wiring } = toolsFor(null);
    assert.equal(tools.read_note, undefined);
    assert.equal(tools.propose_note_change, undefined);
    assert.ok(tools.propose_note_create);

    const missing = await tools.propose_note_create!.execute({
      title: "缺少父节点",
      markdown: "正文\n",
    });
    assert.equal(missing.success, false);
    assert.match(missing.display ?? "", /parent_id/);

    const created = await tools.propose_note_create!.execute({
      parent_id: "function",
      title: "导数笔记",
      markdown: "## 导数\n\n正文\n",
      summary: "新建",
    });
    assert.equal(created.success, true, JSON.stringify(created));
    const proposalRef = (created.data as {
      noteProposal: { proposalId: string; kind: string; changeCount: number };
    }).noteProposal;
    assert.equal(proposalRef.kind, "create");
    assert.deepEqual(wiring.createdProposalIds, [proposalRef.proposalId]);

    const proposal = await noteService.getProposal(proposalRef.proposalId);
    assert.equal(proposal.status, "pending");
    assert.equal(proposal.title, "导数笔记");
    assert.equal(proposal.parentId, "function");
    assert.equal(proposal.parentLabel, "函数");
    const stored = await fse.readJson(
      path.join(mapDir, ".kw-notes", "proposals", `${proposalRef.proposalId}.json`),
    ) as { source?: { sessionId?: string; requestId?: string } };
    assert.deepEqual(stored.source, {
      sessionId: "session-note-tools",
      requestId: wiring.requestId,
    });

    const missingParent = await tools.propose_note_create!.execute({
      parent_id: "no-such-node",
      title: "另一篇",
      markdown: "正文\n",
    });
    assert.equal(missingParent.success, false);
    assert.match(missingParent.display ?? "", /父节点不存在/);
  });

  it("rejects overriding the server-bound parent of a legacy new target", async () => {
    const newTarget: NoteChatTarget = {
      kind: "new",
      parentId: "root",
      source: "reply",
      intent: "create",
      readOnly: false,
      requestId: "00000000-0000-4000-8000-000000000004",
    };
    const { tools } = toolsFor(newTarget);
    const override = await tools.propose_note_create!.execute({
      parent_id: "function",
      title: "另挂父节点",
      markdown: "正文\n",
    });
    assert.equal(override.success, false);
    assert.match(override.display ?? "", /绑定|更换/);

    const accepted = await tools.propose_note_create!.execute({
      title: "新建笔记",
      markdown: "正文\n",
    });
    assert.equal(accepted.success, true, JSON.stringify(accepted));
  });

  it("offers propose_note_create alongside existing-note tools for an explicit new note request", async () => {
    const snapshot = await seed("原文\n");
    const { tools } = toolsFor(target({ revision: snapshot.revision }));
    assert.ok(tools.read_note);
    assert.ok(tools.propose_note_change);
    assert.ok(tools.propose_note_create);

    const created = await tools.propose_note_create!.execute({
      parent_id: "function",
      title: "另起一篇",
      markdown: "新正文\n",
    });
    assert.equal(created.success, true, JSON.stringify(created));
    const proposalId = (created.data as { noteProposal: { proposalId: string } }).noteProposal.proposalId;
    const proposal = await noteService.getProposal(proposalId);
    assert.equal(proposal.parentId, "function");
    assert.equal(proposal.title, "另起一篇");
  });

  it("lets propose_note_create include only this turn's chat images", async () => {
    const bytes = await fse.readFile(RED_IMAGE);
    const image: ChatImage = {
      id: "att_tool_test_image",
      mediaType: "image/png",
      bytes: bytes.byteLength,
      name: "red triangle",
    };
    await fse.ensureDir(path.join(mapDir, "attachments"));
    await fse.writeFile(path.join(mapDir, "attachments", `${image.id}.png`), bytes);
    const newTarget: NoteChatTarget = {
      kind: "new",
      parentId: "root",
      source: "reply",
      intent: "create",
      readOnly: false,
      requestId: "00000000-0000-4000-8000-000000000003",
    };
    const { tools } = toolsFor(newTarget, "session-note-tools", [image]);
    const result = await tools.propose_note_create!.execute({
      title: "Image note",
      markdown: "## Image note\n\nBody\n",
      includeChatImages: true,
    });
    assert.equal(result.success, true, JSON.stringify(result));
    const proposalId = (result.data as {
      noteProposal: { proposalId: string };
    }).noteProposal.proposalId;
    const stored = await fse.readJson(
      path.join(mapDir, ".kw-notes", "proposals", `${proposalId}.json`),
    ) as {
      proposedMarkdown: string;
      attachments?: Array<{ imageId: string; path: string }>;
    };
    assert.equal(stored.attachments?.[0]?.imageId, image.id);
    assert.match(stored.proposedMarkdown, /!\[red triangle\]\(\.\/assets\/[a-f0-9]{64}\.png\)/);

    const rejected = await tools.propose_note_create!.execute({
      title: "Other note",
      markdown: "Body\n",
      attachments: [{ imageId: "att_not_this_turn" }],
    });
    assert.equal(rejected.success, false);
  });

  it("keeps creation and change instructions distinct in the note tool prompt", () => {
    assert.match(NOTE_TOOL_PROMPT_RULES, /新建一篇 Markdown 笔记/);
    assert.match(NOTE_TOOL_PROMPT_RULES, /parent_id/);
    assert.match(NOTE_TOOL_PROMPT_RULES, /propose_note_create/);
    assert.match(NOTE_TOOL_PROMPT_RULES, /普通提问只回答/);
    assert.match(NOTE_TOOL_PROMPT_RULES, /search_nodes/);
  });
});
