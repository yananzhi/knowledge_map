import assert from "node:assert/strict";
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
import { getPendingAskForSession, makeAskUserTools, resolveAskResponse } from "./ask-user-tool.js";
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

async function edit(tools: ReturnType<typeof toolsFor>["tools"], args: Record<string, unknown>) {
  return tools.edit_note!.execute(args);
}

async function create(tools: ReturnType<typeof toolsFor>["tools"], args: Record<string, unknown>) {
  return tools.create_note!.execute(args);
}

function proposalsDir(): string {
  return path.join(mapDir, ".kw-notes", "proposals");
}

async function proposalFiles(): Promise<string[]> {
  return (await fse.pathExists(proposalsDir()))
    ? (await fse.readdir(proposalsDir())).filter((name) => name.endsWith(".json"))
    : [];
}

describe("Note tools: read_note / edit_note / create_note", () => {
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

  it("replaces the bound selection directly on disk, writes Git history, and leaves no proposal behind", async () => {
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

    const edited = await edit(tools, {
      baseRevision: snapshot.revision,
      mode: "replace-selection",
      edits: [{ rangeId: "s1", markdown: "底 × 高 ÷ 2" }],
      summary: "补全公式",
    });
    assert.equal(edited.success, true, JSON.stringify(edited));
    const data = edited.data as { revision: string; changeCount: number; mode: string };
    assert.notEqual(data.revision, snapshot.revision);
    assert.equal(data.changeCount, 1);
    assert.equal(data.mode, "replace-selection");

    const expected = markdown.replace("原文甲：底乘高", "原文甲：底 × 高 ÷ 2");
    assert.equal(await fse.readFile(path.join(mapDir, "nodes", NOTE_ID, "note.md"), "utf8"), expected);
    assert.match(expected, /```\n底乘高\n```/);
    assert.deepEqual(await proposalFiles(), [], "直接修改不应留下建议文件");

    // Direct edit must create an AI Git version so the user can roll back.
    const history = await noteService.listHistory(NOTE_ID, NOTE_UID);
    assert.equal(history.entries[0]?.source, "ai");
    assert.equal(history.entries[0]?.summary, "AI 修改 · 面积课笔记 · 补全公式");

    // The previous read result is invalidated after the edit; continue only after re-reading.
    assert.equal(wiring.readState.baseRevision, null);
    assert.equal(wiring.readState.editedRevision, data.revision);
    const staleEdit = await edit(tools, {
      baseRevision: snapshot.revision,
      mode: "append",
      markdown: "不应写入",
    });
    assert.equal(staleEdit.success, false);
    assert.match(staleEdit.display ?? "", /read_note/);
  });

  it("requires a prior read, the exact read revision, and real range IDs", async () => {
    const snapshot = await seed("A\nB\nC\n");
    const { tools, wiring } = toolsFor(target({ revision: snapshot.revision, selection: { from: 0, to: 1 } }));
    const beforeRead = await edit(tools, {
      baseRevision: snapshot.revision,
      mode: "replace-selection",
      edits: [{ rangeId: "s1", markdown: "X" }],
    });
    assert.equal(beforeRead.success, false);
    assert.match(beforeRead.display ?? "", /read_note/);

    await tools.read_note!.execute({});
    const wrongRevision = await edit(tools, {
      baseRevision: "sha256:not-the-read-revision",
      mode: "replace-selection",
      edits: [{ rangeId: "s1", markdown: "X" }],
    });
    assert.equal(wrongRevision.success, false);
    assert.match(wrongRevision.display ?? "", /baseRevision/);

    const forgedRange = await edit(tools, {
      baseRevision: snapshot.revision,
      mode: "replace-ranges",
      edits: [{ rangeId: "r999", markdown: "X" }],
    });
    assert.equal(forgedRange.success, false);
    assert.match(forgedRange.display ?? "", /rangeId/);

    const overlapping = await edit(tools, {
      baseRevision: snapshot.revision,
      mode: "replace-ranges",
      edits: [{ rangeId: "s1", markdown: "Y" }, { rangeId: "d1", markdown: "Z" }],
    });
    assert.equal(overlapping.success, false);
    assert.match(overlapping.display ?? "", /重叠/);
    assert.equal(wiring.readState.ranges.has("s1"), true);
    assert.equal(await fse.readFile(path.join(mapDir, "nodes", NOTE_ID, "note.md"), "utf8"), "A\nB\nC\n");
  });

  it("replace-text edits exact text, rejects missing/duplicate matches, and supports sequential edits after re-reading", async () => {
    const markdown = "## 公式\n\n面积 = 底乘高\n\n```\n底乘高\n```\n";
    const snapshot = await seed(markdown);
    const { tools } = toolsFor(target({ revision: snapshot.revision, source: "page", intent: "append" }));
    await tools.read_note!.execute({});

    const missing = await edit(tools, {
      baseRevision: snapshot.revision,
      mode: "replace-text",
      edits: [{ oldText: "不存在的原文", markdown: "X" }],
    });
    assert.equal(missing.success, false);
    assert.match(missing.display ?? "", /找不到/);

    const duplicate = await edit(tools, {
      baseRevision: snapshot.revision,
      mode: "replace-text",
      edits: [{ oldText: "底乘高", markdown: "X" }],
    });
    assert.equal(duplicate.success, false);
    assert.match(duplicate.display ?? "", /2 次/);

    const first = await edit(tools, {
      baseRevision: snapshot.revision,
      mode: "replace-text",
      edits: [{ oldText: "面积 = 底乘高", markdown: "面积 = 底 × 高 ÷ 2" }],
      summary: "替换公式",
    });
    assert.equal(first.success, true, JSON.stringify(first));
    assert.equal(
      await fse.readFile(path.join(mapDir, "nodes", NOTE_ID, "note.md"), "utf8"),
      "## 公式\n\n面积 = 底 × 高 ÷ 2\n\n```\n底乘高\n```\n",
      "非目标位置的相同文字不应被改动",
    );

    const noReadYet = await edit(tools, {
      baseRevision: snapshot.revision,
      mode: "append",
      markdown: "继续",
    });
    assert.equal(noReadYet.success, false, "上次修改后必须重新 read_note");

    const secondRead = await tools.read_note!.execute({});
    assert.equal(secondRead.success, true, JSON.stringify(secondRead));
    const secondRevision = (secondRead.data as { revision: string }).revision;
    const second = await edit(tools, {
      baseRevision: secondRevision,
      mode: "replace-text",
      edits: [{ oldText: "## 公式", markdown: "## 公式（已修改）" }],
      summary: "改标题",
    });
    assert.equal(second.success, true, JSON.stringify(second));
    assert.equal(
      await fse.readFile(path.join(mapDir, "nodes", NOTE_ID, "note.md"), "utf8"),
      "## 公式（已修改）\n\n面积 = 底 × 高 ÷ 2\n\n```\n底乘高\n```\n",
    );
    const history = await noteService.listHistory(NOTE_ID, NOTE_UID);
    assert.equal(history.entries.length >= 2, true);
  });

  it("supports replaceAll for repeated oldText and rejects an unchanged edit", async () => {
    const snapshot = await seed("A\nA\n");
    const { tools } = toolsFor(target({ revision: snapshot.revision, source: "page", intent: "append" }));
    await tools.read_note!.execute({});
    const same = await edit(tools, {
      baseRevision: snapshot.revision,
      mode: "replace-text",
      edits: [{ oldText: "A", markdown: "A", replaceAll: true }],
    });
    assert.equal(same.success, false);
    assert.match(same.display ?? "", /相同/);

    const replaced = await edit(tools, {
      baseRevision: snapshot.revision,
      mode: "replace-text",
      edits: [{ oldText: "A", markdown: "B", replaceAll: true }],
    });
    assert.equal(replaced.success, true, JSON.stringify(replaced));
    assert.equal(await fse.readFile(path.join(mapDir, "nodes", NOTE_ID, "note.md"), "utf8"), "B\nB\n");
  });

  it("reads segments, appends with proper separation, and gates rewrite by full read and intent", async () => {
    const markdown = "0123456789\n";
    const snapshot = await seed(markdown);
    const rewriteTarget = target({ revision: snapshot.revision, intent: "rewrite", source: "page" });
    delete rewriteTarget.selection;

    const rewriteTools = toolsFor(rewriteTarget);
    const partial = await rewriteTools.tools.read_note!.execute({ from: 0, to: 4 });
    assert.equal((partial.data as { fullRead: boolean }).fullRead, false);
    const gated = await edit(rewriteTools.tools, {
      baseRevision: snapshot.revision,
      mode: "rewrite",
      markdown: "full replacement\n",
    });
    assert.equal(gated.success, false);
    assert.match(gated.display ?? "", /read_note|完整稿/);

    const rest = await rewriteTools.tools.read_note!.execute({ from: 4 });
    assert.equal((rest.data as { fullRead: boolean }).fullRead, true);
    const rewritten = await edit(rewriteTools.tools, {
      baseRevision: snapshot.revision,
      mode: "rewrite",
      markdown: "full replacement\n",
    });
    assert.equal(rewritten.success, true, JSON.stringify(rewritten));
    assert.equal(await fse.readFile(path.join(mapDir, "nodes", NOTE_ID, "note.md"), "utf8"), "full replacement\n");

    const appendSnapshot = await seed("base\n");
    const appendTools = toolsFor(target({ revision: appendSnapshot.revision, source: "page", intent: "append" }));
    await appendTools.tools.read_note!.execute({});
    const appended = await edit(appendTools.tools, {
      baseRevision: appendSnapshot.revision,
      mode: "append",
      markdown: "追加段落\n",
    });
    assert.equal(appended.success, true, JSON.stringify(appended));
    assert.equal(
      await fse.readFile(path.join(mapDir, "nodes", NOTE_ID, "note.md"), "utf8"),
      "base\n\n追加段落\n",
    );

    const intentSnapshot = await seed("base again\n");
    const noIntent = toolsFor(target({ revision: intentSnapshot.revision }));
    if (noIntent.wiring.target) delete noIntent.wiring.target.selection;
    await noIntent.tools.read_note!.execute({});
    const unauthorized = await edit(noIntent.tools, {
      baseRevision: intentSnapshot.revision,
      mode: "rewrite",
      markdown: "another\n",
    });
    assert.equal(unauthorized.success, false);
    assert.match(unauthorized.display ?? "", /授权|整篇/);
  });

  it("rejects edits for a read-only target while still allowing reads", async () => {
    const snapshot = await seed("A\nB\nC\n");
    const { tools } = toolsFor(target({ revision: snapshot.revision, readOnly: true, selection: { from: 0, to: 1 } }));
    const read = await tools.read_note!.execute({});
    assert.equal(read.success, true);
    assert.equal((read.data as { readOnly: boolean }).readOnly, true);
    const edited = await edit(tools, {
      baseRevision: snapshot.revision,
      mode: "replace-selection",
      edits: [{ rangeId: "s1", markdown: "X" }],
    });
    assert.equal(edited.success, false);
    assert.match(edited.display ?? "", /只读/);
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

  it("exposes edit_note / create_note only for existing targets and creates notes directly", async () => {
    const newTarget: NoteChatTarget = {
      kind: "new",
      parentId: "root",
      source: "reply",
      intent: "create",
      readOnly: false,
      requestId: "00000000-0000-4000-8000-000000000002",
    };
    const before = await mapService.readFullMap(FIXTURE_MAP_A);
    const { tools } = toolsFor(newTarget);
    assert.equal(tools.read_note, undefined);
    assert.equal(tools.edit_note, undefined);
    assert.ok(tools.create_note);

    const existing = toolsFor(target());
    assert.ok(existing.tools.read_note);
    assert.ok(existing.tools.edit_note);
    assert.ok(existing.tools.create_note, "existing targets can still create a separate new note");
    assert.equal(existing.tools.edit_note?.readOnly, false);
    assert.equal(existing.tools.read_note?.readOnly, true);

    const created = await create(tools, {
      title: "新建笔记",
      markdown: "## 新建笔记\n\n正文\n",
      summary: "新建",
    });
    assert.equal(created.success, true, JSON.stringify(created));
    const createdData = created.data as {
      nodeId: string; noteUid: string; label: string; revision: string; commit: string;
    };
    assert.equal(createdData.label, "新建笔记");
    assert.deepEqual(created.updated_nodes, [createdData.nodeId]);

    const mapAfter = await mapService.readFullMap(FIXTURE_MAP_A);
    assert.equal(mapAfter.nodes[createdData.nodeId]?.label, "新建笔记");
    assert.notDeepEqual(mapAfter, before);
    assert.equal(
      await fse.readFile(path.join(mapDir, "nodes", createdData.nodeId, "note.md"), "utf8"),
      "## 新建笔记\n\n正文\n",
    );
    assert.deepEqual(await proposalFiles(), []);
    const history = await noteService.listHistory(createdData.nodeId, createdData.noteUid);
    assert.equal(history.entries[0]?.source, "ai");
    assert.equal(history.entries[0]?.summary, "AI 新建 · 新建笔记");

    const duplicate = await create(tools, {
      title: "函数",
      markdown: "重复标题",
    });
    assert.equal(duplicate.success, false);
    assert.match(duplicate.display ?? "", /同名|可用名称/);
    assert.deepEqual(await mapService.readFullMap(FIXTURE_MAP_A), mapAfter);
  });

  it("lets the agent choose parent_id when no note target is bound", async () => {
    const { tools } = toolsFor(null);
    assert.equal(tools.read_note, undefined);
    assert.equal(tools.edit_note, undefined);
    assert.ok(tools.create_note);

    const missing = await create(tools, {
      title: "缺少父节点",
      markdown: "正文\n",
    });
    assert.equal(missing.success, false);
    assert.match(missing.display ?? "", /parent_id/);

    const created = await create(tools, {
      parent_id: "function",
      title: "导数笔记",
      markdown: "## 导数\n\n正文\n",
      summary: "新建",
    });
    assert.equal(created.success, true, JSON.stringify(created));
    const createdData = created.data as { nodeId: string; label: string };
    const mapAfter = await mapService.readFullMap(FIXTURE_MAP_A);
    assert.equal(mapAfter.nodes[createdData.nodeId]?.parent, "function");

    const missingParent = await create(tools, {
      parent_id: "no-such-node",
      title: "另一篇",
      markdown: "正文\n",
    });
    assert.equal(missingParent.success, false);
    assert.match(missingParent.display ?? "", /父节点不存在/);
  });

  it("rejects overriding the server-bound parent of a new target", async () => {
    const newTarget: NoteChatTarget = {
      kind: "new",
      parentId: "root",
      source: "reply",
      intent: "create",
      readOnly: false,
      requestId: "00000000-0000-4000-8000-000000000004",
    };
    const { tools } = toolsFor(newTarget);
    const override = await create(tools, {
      parent_id: "function",
      title: "另挂父节点",
      markdown: "正文\n",
    });
    assert.equal(override.success, false);
    assert.match(override.display ?? "", /绑定|更换/);

    const accepted = await create(tools, {
      title: "新建笔记",
      markdown: "正文\n",
    });
    assert.equal(accepted.success, true, JSON.stringify(accepted));
  });

  it("offers create_note alongside existing-note tools for an explicit new note request", async () => {
    const snapshot = await seed("原文\n");
    const { tools } = toolsFor(target({ revision: snapshot.revision }));
    assert.ok(tools.read_note);
    assert.ok(tools.edit_note);
    assert.ok(tools.create_note);

    const created = await create(tools, {
      parent_id: "function",
      title: "另起一篇",
      markdown: "新正文\n",
    });
    assert.equal(created.success, true, JSON.stringify(created));
    const data = created.data as { nodeId: string };
    const mapAfter = await mapService.readFullMap(FIXTURE_MAP_A);
    assert.equal(mapAfter.nodes[data.nodeId]?.parent, "function");
  });

  it("includes only this turn's chat images when creating a note", async () => {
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
    const result = await create(tools, {
      title: "Image note",
      markdown: "## Image note\n\nBody\n",
      includeChatImages: true,
    });
    assert.equal(result.success, true, JSON.stringify(result));
    const { nodeId } = result.data as { nodeId: string };
    const noteBody = await fse.readFile(path.join(mapDir, "nodes", nodeId, "note.md"), "utf8");
    assert.match(noteBody, /!\[red triangle\]\(\.\/assets\/[a-f0-9]{64}\.png\)/);
    const assetName = /\.\/assets\/([a-f0-9]{64}\.png)/.exec(noteBody)?.[1];
    assert.ok(assetName);
    assert.equal(await fse.pathExists(path.join(mapDir, "nodes", nodeId, "assets", assetName)), true);

    const rejected = await create(tools, {
      title: "Other note",
      markdown: "Body\n",
      attachments: [{ imageId: "att_not_this_turn" }],
    });
    assert.equal(rejected.success, false);
  });

  it("lets the user confirm a whole-note rewrite through ask_user and retry rewrite in the same turn", async () => {
    const snapshot = await seed("base content\n");
    const sessionId = "session-rewrite-confirm";
    const { tools, wiring } = toolsFor(target({ revision: snapshot.revision, source: "page", intent: "append" }), sessionId);
    await tools.read_note!.execute({});

    const rejected = await edit(tools, {
      baseRevision: snapshot.revision,
      mode: "rewrite",
      markdown: "full replacement\n",
    });
    assert.equal(rejected.success, false);
    assert.match(rejected.display ?? "", /ask_user/);
    assert.equal(wiring.readState.rewriteApprovedByUser, false);

    const ctx: ToolContext = {
      userId: FIXTURE_USER,
      dataDir: mapsDir,
      mapService,
      noteTools: wiring,
      rawLog: { sessionId, sessionTitle: null },
    };
    const askTools = makeAskUserTools(ctx);
    const pendingPromise = askTools.ask_user!.execute({
      question: "整篇重写会覆盖当前笔记的全部正文，是否确认？",
      options: ["确认，按上述方式重写并覆盖全文", "暂不覆盖，先保留原文"],
    });
    const pending = getPendingAskForSession(FIXTURE_USER, sessionId);
    assert.ok(pending);
    resolveAskResponse(FIXTURE_USER, sessionId, pending.ask_id, {
      selected_options: ["确认，按上述方式重写并覆盖全文"],
      free_text: "",
    });
    const answer = await pendingPromise;
    assert.equal(answer.success, true);
    assert.equal(wiring.readState.rewriteApprovedByUser, true);

    const rewritten = await edit(tools, {
      baseRevision: snapshot.revision,
      mode: "rewrite",
      markdown: "full replacement\n",
    });
    assert.equal(rewritten.success, true, JSON.stringify(rewritten));
    assert.equal(await fse.readFile(path.join(mapDir, "nodes", NOTE_ID, "note.md"), "utf8"), "full replacement\n");
  });

  it("keeps the note tool prompt aligned with direct editing and clean note content", () => {
    assert.match(NOTE_TOOL_PROMPT_RULES, /edit_note/);
    assert.match(NOTE_TOOL_PROMPT_RULES, /create_note/);
    assert.match(NOTE_TOOL_PROMPT_RULES, /read_note/);
    assert.match(NOTE_TOOL_PROMPT_RULES, /直接/);
    assert.match(NOTE_TOOL_PROMPT_RULES, /思考过程/);
    assert.match(NOTE_TOOL_PROMPT_RULES, /工具调用过程/);
    assert.match(NOTE_TOOL_PROMPT_RULES, /整段回答原文/);
    assert.match(NOTE_TOOL_PROMPT_RULES, /普通提问只回答/);
    assert.match(NOTE_TOOL_PROMPT_RULES, /search_nodes/);
    assert.match(NOTE_TOOL_PROMPT_RULES, /ask_user/);
    assert.doesNotMatch(NOTE_TOOL_PROMPT_RULES, /propose_note_/);
  });
});
