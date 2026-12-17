import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION, type KnowledgeNode } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../_test-utils.js";
import { ensureCatalog, registerMap } from "../knowledge-maps/catalog-service.js";
import { resolveDataSpace, resolveLayout } from "../knowledge-maps/paths.js";
import { resolveMapScope, type MapScope } from "../knowledge-maps/map-scope.js";
import {
  createPreviewRecord,
  type MapOperationPreviewContext,
} from "../knowledge-maps/preview-service.js";
import { commitPublish, finalizePublish } from "../knowledge-maps/publish-service.js";
import { updateOperation } from "../knowledge-maps/operation-service.js";
import { isMapErrorCode } from "../knowledge-maps/catalog-service.js";
import {
  buildTransferChanges,
  buildTransferPreview,
  buildUndoChanges,
  buildUndoPreview,
  type TransferMode,
} from "./transfer-service.js";
import { noteManagedAssetPath, sha256Hex } from "../notes/note-assets.js";

const TEST_DIR = path.join(process.cwd(), "data-test-map-transfer");
const USER = "default";
const A = "map-math";
const B = "map-functions";

function layout() {
  return resolveLayout(TEST_DIR);
}

function space() {
  return resolveDataSpace(layout(), USER);
}

async function seed(): Promise<void> {
  await ensureCatalog({
    layout: layout(),
    userId: USER,
    firstMap: { id: A, name: "数学", legacy: true },
    now: "2026-01-01T00:00:00.000Z",
  });
  await registerMap(layout(), USER, { name: "函数专题", requestedId: B });
  await fse.outputJson(path.join(space().mapDirOf(A), "map.json"), {
    id: "root",
    label: "数学",
    _version: CURRENT_DATA_VERSION,
    _migration_failed: false,
    children: [{ id: "math", label: "数学", ref: "nodes/math/node.json" }],
  });
  await fse.outputJson(path.join(space().mapDirOf(B), "map.json"), {
    id: "root",
    label: "函数专题",
    _version: CURRENT_DATA_VERSION,
    _migration_failed: false,
    children: [
      { id: "function", label: "旧函数", ref: "nodes/function/node.json" },
      { id: "linker", label: "软链", ref: "nodes/linker/node.json" },
    ],
  });

  const writeNode = async (mapId: string, node: Partial<KnowledgeNode> & { id: string }) => {
    await fse.outputJson(path.join(space().mapDirOf(mapId), "nodes", node.id, "node.json"), {
      children: [],
      _version: CURRENT_DATA_VERSION,
      ...node,
    });
  };

  await writeNode(A, { id: "math", label: "数学", children: ["function", "algebra"] });
  await writeNode(A, {
    id: "function",
    label: "函数",
    parent: "math",
    children: ["linear"],
    relations: ["algebra"],
    html_files: ["intro.html"],
    primary_html_file: "intro.html",
  });
  await fse.outputJson(path.join(space().mapDirOf(A), "nodes/function/mastery.json"), {
    mastery: "learning",
    _version: 3,
  });
  await fse.outputFile(
    path.join(space().mapDirOf(A), "nodes/function/intro.html"),
    `<a href="/api/pages/${A}/linear/">next</a>`,
  );
  await writeNode(A, { id: "linear", label: "一次函数", parent: "function" });
  await fse.outputFile(path.join(space().mapDirOf(A), "nodes/linear/linear.html"), "<h1>L</h1>");
  await writeNode(A, { id: "algebra", label: "代数", parent: "math" });
  await writeNode(B, { id: "function", label: "旧函数" });
  await writeNode(B, { id: "linker", label: "软链", link_target: "function" });
}

async function scopes(): Promise<{ source: MapScope; target: MapScope }> {
  return {
    source: await resolveMapScope(layout(), USER, A),
    target: await resolveMapScope(layout(), USER, B),
  };
}

function context(
  source: MapScope,
  target: MapScope,
  mode: TransferMode,
  roots: string[],
): MapOperationPreviewContext {
  return {
    layout: layout(),
    space: space(),
    userId: USER,
    type: mode,
    sourceMapId: A,
    targetMapId: B,
    parentId: "root",
    input: { roots },
    sourceScope: source,
    targetScope: target,
  };
}

async function apply(
  ctx: MapOperationPreviewContext,
  mode: TransferMode,
): Promise<{ preview: Awaited<ReturnType<typeof createPreviewRecord>>["preview"]; operation: Awaited<ReturnType<typeof createPreviewRecord>>["operation"] }> {
  const draft = await buildTransferPreview(ctx, mode);
  const created = await createPreviewRecord(space(), {
    type: mode,
    sourceMapId: A,
    targetMapId: B,
    parentId: "root",
    summary: draft.summary,
    effects: draft.effects ?? [],
    facts: draft.facts ?? [],
    warnings: draft.warnings ?? [],
    handlerInput: draft.handler_input,
    objects: draft.objects ?? [],
  });
  const changes = await buildTransferChanges(ctx, created.preview, mode);
  await commitPublish(space(), { operationId: created.operation.operation_id, changes });
  await finalizePublish(space(), created.operation.operation_id, {
    summary: draft.summary,
    objects: draft.objects ?? [],
  });
  return created;
}

async function targetNode(id: string): Promise<KnowledgeNode> {
  return fse.readJson(path.join(space().mapDirOf(B), "nodes", id, "node.json"));
}

describe("F07/F08 map-transfer 核心", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await seed();
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("copy 预览：闭合子树 + 同名冲突 + 页面计数", async () => {
    const { source, target } = await scopes();
    const draft = await buildTransferPreview(context(source, target, "copy", ["function"]), "copy");
    assert.equal(draft.objects?.length, 2); // function + linear
    const map = new Map((draft.objects ?? []).map((o) => [o.source_id, o.target_id]));
    assert.equal(map.get("function"), "function-n2");
    assert.equal(map.get("linear"), "linear");
    assert.ok(draft.summary.includes("2 个节点"));
  });

  it("copy 应用：目标节点/页面/互链改写；源不变；个人记录不随迁", async () => {
    const { source, target } = await scopes();
    await apply(context(source, target, "copy", ["function"]), "copy");

    const copied = await targetNode("function-n2");
    assert.equal(copied.label, "函数");
    assert.deepEqual(copied.children, ["linear"]);
    assert.deepEqual(copied.relations, []); // algebra 不在子树，默认 drop
    const html = await fse.readFile(
      path.join(space().mapDirOf(B), "nodes/function-n2/intro.html"),
      "utf-8",
    );
    assert.match(html, new RegExp(`/api/pages/${B}/linear/`));
    assert.equal(
      await fse.pathExists(path.join(space().mapDirOf(B), "nodes/function-n2/mastery.json")),
      false,
    );
    assert.equal(await fse.pathExists(path.join(space().mapDirOf(A), "nodes/function/node.json")), true);
  });

  it("move 应用：目标含 mastery，源节点与父索引移除", async () => {
    const { source, target } = await scopes();
    await apply(context(source, target, "move", ["function"]), "move");

    assert.equal(await fse.pathExists(path.join(space().mapDirOf(B), "nodes/function-n2/mastery.json")), true);
    assert.equal(await fse.pathExists(path.join(space().mapDirOf(A), "nodes/function")), false);
    assert.equal(await fse.pathExists(path.join(space().mapDirOf(A), "nodes/linear")), false);
    const math = await fse.readJson(path.join(space().mapDirOf(A), "nodes/math/node.json"));
    assert.deepEqual(math.children, ["algebra"]);
  });

  it("目标父节点是软链接 → INVALID_REQUEST", async () => {
    const { source, target } = await scopes();
    const ctx = {
      ...context(source, target, "copy", ["function"]),
      parentId: "linker",
    };
    await assert.rejects(
      () => buildTransferPreview(ctx, "copy"),
      (err: unknown) => isMapErrorCode(err, "INVALID_REQUEST"),
    );
  });

  it("目标图快照记录后又被修改 → 撤销被 REVERT_BLOCKED", async () => {
    const { source, target } = await scopes();
    const created = await apply(context(source, target, "copy", ["function"]), "copy");
    await updateOperation(space(), created.operation.operation_id, {
      target_snapshot: {
        status: "recorded",
        commit: "deadbeef",
        pending_id: null,
        updated_at: new Date().toISOString(),
      },
    });
    await fse.writeJson(path.join(space().mapDirOf(B), "nodes/function-n2/node.json"), {
      id: "function-n2",
      label: "被改过",
      children: [],
      _version: CURRENT_DATA_VERSION,
    });
    const undoContext = {
      ...context(source, target, "copy", []),
      type: "copy-undo" as const,
      input: { original_operation_id: created.operation.operation_id },
    };
    await assert.rejects(
      () => buildUndoPreview(undoContext, "copy-undo"),
      (err: unknown) => isMapErrorCode(err, "REVERT_BLOCKED"),
    );
  });

  it("copy-undo：删除副本，源图不变", async () => {
    const { source, target } = await scopes();
    const created = await apply(context(source, target, "copy", ["function"]), "copy");
    const undoContext = {
      ...context(source, target, "copy", []),
      type: "copy-undo" as const,
      input: { original_operation_id: created.operation.operation_id },
    };
    const draft = await buildUndoPreview(undoContext, "copy-undo");
    const undoPreview = await createPreviewRecord(space(), {
      type: "copy-undo",
      sourceMapId: A,
      targetMapId: B,
      parentId: "root",
      summary: draft.summary,
      effects: draft.effects ?? [],
      facts: draft.facts ?? [],
      warnings: draft.warnings ?? [],
      handlerInput: draft.handler_input,
      objects: draft.objects ?? [],
    });
    const changes = await buildUndoChanges(undoContext, undoPreview.preview, "copy-undo");
    await commitPublish(space(), { operationId: undoPreview.operation.operation_id, changes });
    await finalizePublish(space(), undoPreview.operation.operation_id, { summary: draft.summary });

    assert.equal(await fse.pathExists(path.join(space().mapDirOf(B), "nodes/function-n2")), false);
    assert.equal(await fse.pathExists(path.join(space().mapDirOf(A), "nodes/function/node.json")), true);
  });

  it("move-undo：还原原 ID/目录/个人记录，目标删除", async () => {
    const { source, target } = await scopes();
    const created = await apply(context(source, target, "move", ["function"]), "move");
    const undoContext = {
      ...context(source, target, "move", []),
      type: "move-undo" as const,
      input: { original_operation_id: created.operation.operation_id },
    };
    const draft = await buildUndoPreview(undoContext, "move-undo");
    const undoPreview = await createPreviewRecord(space(), {
      type: "move-undo",
      sourceMapId: A,
      targetMapId: B,
      parentId: "root",
      summary: draft.summary,
      effects: draft.effects ?? [],
      facts: draft.facts ?? [],
      warnings: draft.warnings ?? [],
      handlerInput: draft.handler_input,
      objects: draft.objects ?? [],
    });
    const changes = await buildUndoChanges(undoContext, undoPreview.preview, "move-undo");
    await commitPublish(space(), { operationId: undoPreview.operation.operation_id, changes });
    await finalizePublish(space(), undoPreview.operation.operation_id, { summary: draft.summary });

    assert.equal(await fse.pathExists(path.join(space().mapDirOf(A), "nodes/function/node.json")), true);
    assert.equal(await fse.pathExists(path.join(space().mapDirOf(A), "nodes/function/mastery.json")), true);
    assert.equal(await fse.pathExists(path.join(space().mapDirOf(B), "nodes/function-n2")), false);
    const math = await fse.readJson(path.join(space().mapDirOf(A), "nodes/math/node.json"));
    assert.deepEqual(math.children.sort(), ["algebra", "function"]);
  });

  async function addNoteNode(
    mapId: string,
    nodeId: string,
    label: string,
    noteUid: string,
    markdown: string,
    imageBytes: Buffer,
    assetPath: string,
  ): Promise<void> {
    const mapPath = path.join(space().mapDirOf(mapId), "map.json");
    const map = await fse.readJson(mapPath) as { children: Array<{ id: string; label: string; ref: string }> };
    map.children.push({ id: nodeId, label, ref: `nodes/${nodeId}/node.json` });
    await fse.outputJson(mapPath, map);
    const nodeDir = path.join(space().mapDirOf(mapId), "nodes", nodeId);
    await fse.ensureDir(path.join(nodeDir, "assets"));
    await fse.writeFile(path.join(nodeDir, "note.md"), markdown, "utf8");
    await fse.writeFile(path.join(nodeDir, assetPath.replace(/^\.\//, "")), imageBytes);
    await fse.outputJson(path.join(nodeDir, "node.json"), {
      id: nodeId,
      label,
      node_type: "page:note",
      note_uid: noteUid,
      children: [],
      _version: CURRENT_DATA_VERSION,
    });
  }

  it("copies notes with a new UID and independent bytes, and moves notes while keeping the original UID", async () => {
    const red = await fse.readFile(new URL("../../../../frontend/e2e/fixtures/notes/math/assets/triangle.png", import.meta.url));
    const sha = sha256Hex(red);
    const assetPath = noteManagedAssetPath(sha, "image/png");
    const copyUid = randomUUID();
    const moveUid = randomUUID();
    const copyBody = `# Copy note\n\n![red](${assetPath})\n`;
    const moveBody = `# Move note\n\n![red](${assetPath})\n`;
    await addNoteNode(A, "copy-note", "Copy note", copyUid, copyBody, red, assetPath);
    await addNoteNode(A, "move-note", "Move note", moveUid, moveBody, red, assetPath);
    const { source, target } = await scopes();

    await apply(context(source, target, "copy", ["copy-note"]), "copy");
    const copied = await targetNode("copy-note");
    assert.equal(copied.node_type, "page:note");
    assert.ok(copied.note_uid && copied.note_uid !== copyUid);
    const targetCopyDir = path.join(space().mapDirOf(B), "nodes", "copy-note");
    assert.equal(await fse.readFile(path.join(targetCopyDir, "note.md"), "utf8"), copyBody);
    assert.deepEqual(await fse.readFile(path.join(targetCopyDir, "assets", `${sha}.png`)), red);
    assert.equal(await fse.pathExists(path.join(space().mapDirOf(A), "nodes", "copy-note", "note.md")), true);

    const moveCreated = await apply(context(source, target, "move", ["move-note"]), "move");
    const moved = await targetNode("move-note");
    assert.equal(moved.note_uid, moveUid);
    assert.equal(
      await fse.readFile(path.join(space().mapDirOf(B), "nodes", "move-note", "note.md"), "utf8"),
      moveBody,
    );
    assert.equal(await fse.pathExists(path.join(space().mapDirOf(A), "nodes", "move-note")), false);
    const sourceMap = await fse.readJson(path.join(space().mapDirOf(A), "map.json")) as {
      children: Array<{ id: string }>;
    };
    assert.equal(sourceMap.children.some((child) => child.id === "move-note"), false);

    const undoContext = {
      ...context(source, target, "move", []),
      type: "move-undo" as const,
      input: { original_operation_id: moveCreated.operation.operation_id },
    };
    const undoDraft = await buildUndoPreview(undoContext, "move-undo");
    const undoPreview = await createPreviewRecord(space(), {
      type: "move-undo",
      sourceMapId: A,
      targetMapId: B,
      parentId: "root",
      summary: undoDraft.summary,
      effects: undoDraft.effects ?? [],
      facts: undoDraft.facts ?? [],
      warnings: undoDraft.warnings ?? [],
      handlerInput: undoDraft.handler_input,
      objects: undoDraft.objects ?? [],
    });
    const undoChanges = await buildUndoChanges(undoContext, undoPreview.preview, "move-undo");
    await commitPublish(space(), { operationId: undoPreview.operation.operation_id, changes: undoChanges });
    await finalizePublish(space(), undoPreview.operation.operation_id, { summary: undoDraft.summary });

    const restored = await fse.readJson(path.join(space().mapDirOf(A), "nodes", "move-note", "node.json")) as {
      note_uid?: string;
    };
    assert.equal(restored.note_uid, moveUid);
    assert.equal(
      await fse.readFile(path.join(space().mapDirOf(A), "nodes", "move-note", "note.md"), "utf8"),
      moveBody,
    );
    assert.equal(await fse.pathExists(path.join(space().mapDirOf(B), "nodes", "move-note")), false);
  });

  it("blocks moving a note when the target map already has the same note UID", async () => {
    const red = await fse.readFile(new URL("../../../../frontend/e2e/fixtures/notes/math/assets/triangle.png", import.meta.url));
    const sha = sha256Hex(red);
    const assetPath = noteManagedAssetPath(sha, "image/png");
    const collisionUid = randomUUID();
    const body = `# Collision\n\n![red](${assetPath})\n`;
    await addNoteNode(A, "collision-note", "Collision", collisionUid, body, red, assetPath);
    await addNoteNode(B, "existing-note", "Existing", collisionUid, body, red, assetPath);
    const { source, target } = await scopes();

    await assert.rejects(
      () => buildTransferPreview(context(source, target, "move", ["collision-note"]), "move"),
      (error: unknown) => isMapErrorCode(error, "INVALID_REQUEST"),
    );

    await apply(context(source, target, "copy", ["collision-note"]), "copy");
    const copied = await targetNode("collision-note");
    assert.ok(copied.note_uid && copied.note_uid !== collisionUid);
  });

  it("copy-undo detects note body or image changes through the shared package digest", async () => {
    const red = await fse.readFile(new URL("../../../../frontend/e2e/fixtures/notes/math/assets/triangle.png", import.meta.url));
    const blue = await fse.readFile(new URL("../../../../frontend/e2e/fixtures/notes/review/assets/triangle.png", import.meta.url));
    const sha = sha256Hex(red);
    const assetPath = noteManagedAssetPath(sha, "image/png");
    const body = `# Undo note\n\n![red](${assetPath})\n`;
    await addNoteNode(A, "undo-body", "Undo body", randomUUID(), body, red, assetPath);
    await addNoteNode(A, "undo-image", "Undo image", randomUUID(), body, red, assetPath);
    const { source, target } = await scopes();

    const bodyOperation = await apply(context(source, target, "copy", ["undo-body"]), "copy");
    await fse.appendFile(path.join(space().mapDirOf(B), "nodes", "undo-body", "note.md"), "\nchanged\n", "utf8");
    const bodyUndoContext = {
      ...context(source, target, "copy", []),
      type: "copy-undo" as const,
      input: { original_operation_id: bodyOperation.operation.operation_id },
    };
    await assert.rejects(
      () => buildUndoPreview(bodyUndoContext, "copy-undo"),
      (error: unknown) => isMapErrorCode(error, "REVERT_BLOCKED"),
    );

    const imageOperation = await apply(context(source, target, "copy", ["undo-image"]), "copy");
    await fse.writeFile(
      path.join(space().mapDirOf(B), "nodes", "undo-image", "assets", `${sha}.png`),
      blue,
    );
    const imageUndoContext = {
      ...context(source, target, "copy", []),
      type: "copy-undo" as const,
      input: { original_operation_id: imageOperation.operation.operation_id },
    };
    await assert.rejects(
      () => buildUndoPreview(imageUndoContext, "copy-undo"),
      (error: unknown) => isMapErrorCode(error, "REVERT_BLOCKED"),
    );
  });

  it("rewrites note Markdown links across maps and keeps copy-undo comparable", async () => {
    const red = await fse.readFile(new URL("../../../../frontend/e2e/fixtures/notes/math/assets/triangle.png", import.meta.url));
    const sha = sha256Hex(red);
    const assetPath = noteManagedAssetPath(sha, "image/png");
    const body = [
      "# Links",
      "",
      `![red](${assetPath})`,
      "",
      `[explicit](/api/users/${USER}/maps/${A}/pages/function/note.md?x=1#h)`,
      `[legacy](/api/pages/${A}/function/note.md)`,
      "[direct](./function#anchor)",
      `[outside](/api/users/${USER}/maps/${A}/pages/outside/note.md)`,
      "[external](https://example.com/function)",
      `\`[code](/api/pages/${A}/function)\``,
    ].join("\n");
    await addNoteNode(A, "link-note", "Link note", randomUUID(), body, red, assetPath);
    const { source, target } = await scopes();
    const ctx = context(source, target, "copy", ["function", "link-note"]);
    const created = await apply(ctx, "copy");
    const copiedBody = await fse.readFile(
      path.join(space().mapDirOf(B), "nodes", "link-note", "note.md"),
      "utf8",
    );
    assert.match(copiedBody, new RegExp(`/api/users/${USER}/maps/${B}/pages/function-n2/note\\.md\\?x=1#h`));
    assert.match(copiedBody, new RegExp(`/api/pages/${B}/function-n2/note\\.md`));
    assert.match(copiedBody, /\[direct\]\(\.\/function-n2#anchor\)/);
    assert.match(copiedBody, /about:blank#kw-outside-reference/);
    assert.match(copiedBody, /https:\/\/example\.com\/function/);
    assert.match(copiedBody, new RegExp(`\`\\[code\\]\\(/api/pages/${A}/function\\)\``));

    const undoContext = {
      ...context(source, target, "copy", []),
      type: "copy-undo" as const,
      input: { original_operation_id: created.operation.operation_id },
    };
    const undoDraft = await buildUndoPreview(undoContext, "copy-undo");
    assert.ok(undoDraft.summary.length > 0);
  });
});
