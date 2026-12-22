import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION, KnowledgeNodeSchema } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import { noteManagedAssetPath, sha256Hex } from "./notes/note-assets.js";

const TEST_DIR = path.join(process.cwd(), "data-test-note-map-service");
const NOTE_UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";

void describe("MapService Markdown note boundaries", () => {
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  void it("keeps the failed-migration schema scoped to its map", async () => {
    const maps: ReadonlyArray<{ mapId: string; version: number; failed: boolean }> = [
      { mapId: "map-broken", version: 16, failed: true },
      { mapId: "map-current", version: CURRENT_DATA_VERSION, failed: false },
    ];
    for (const { mapId, version, failed } of maps) {
      const userDir = path.join(TEST_DIR, mapId);
      await fse.ensureDir(userDir);
      await fse.writeJson(path.join(userDir, "map.json"), {
        _version: version,
        ...(failed ? { _migration_failed: true } : {}),
        id: "root",
        label: mapId,
        children: [],
      });
    }

    const service = new MapService(TEST_DIR);
    await service.readMap("map-broken");
    await service.readMap("map-current");
    const note = KnowledgeNodeSchema.parse({
      id: "area-notes",
      label: "Area notes",
      node_type: "page:note",
      note_uid: NOTE_UID,
      _version: CURRENT_DATA_VERSION,
    });

    await assert.rejects(service.addNoteNode("map-broken", "root", note), /successfully migrated V17 map/);
    assert.equal(await fse.pathExists(path.join(TEST_DIR, "map-broken", "nodes", "area-notes", "node.json")), false);

    await service.addNoteNode("map-current", "root", note);
    const stored = await fse.readJson(path.join(TEST_DIR, "map-current", "nodes", "area-notes", "node.json"));
    assert.equal(stored._version, CURRENT_DATA_VERSION);
    assert.equal(stored.note_uid, NOTE_UID);
  });

  void it("projects note identity through links and rejects generic or HTML writes", async () => {
    const service = new MapService(TEST_DIR);
    await service.initUser("owner", [{ id: "math", label: "Math" }]);
    const note = {
      id: "area-notes",
      label: "Area notes",
      node_type: "page:note" as const,
      note_uid: NOTE_UID,
    };
    await service.addNoteNode("owner", "root", note);
    await service.addLinkNode("owner", "root", {
      id: "area-notes-alias",
      label: "Notes alias",
      link_target: "area-notes",
    });

    const map = await service.readFullMap("owner");
    assert.equal(map.nodes["area-notes"].has_note, true);
    assert.equal(map.nodes["area-notes"].note_uid, NOTE_UID);
    assert.equal(map.nodes["area-notes-alias"].has_note, true);
    assert.equal(map.nodes["area-notes-alias"].note_uid, NOTE_UID);
    assert.equal(map.nodes["area-notes-alias"].note_source_id, "area-notes");

    const currentNote = await service.readNode("owner", "area-notes");
    await service.writeNode("owner", { ...currentNote, label: "Renamed notes" });
    await assert.rejects(
      service.writeNode("owner", { ...currentNote, node_type: "knowledge", note_uid: undefined }),
      /identity/,
    );
    await assert.rejects(
      service.writeNode("owner", { ...currentNote, note_uid: "f0fcfca0-ecfc-4ff8-a084-73aeb6118ed2" }),
      /immutable/,
    );
    await assert.rejects(service.addNoteNode("owner", "root", { ...note, id: "math" }), /already exists/);
    await assert.rejects(service.addNode("owner", "root", note), /addNoteNode/);
    await assert.rejects(service.writeNode("owner", { ...note, id: "new-notes" }), /addNoteNode/);
    assert.equal(await fse.pathExists(path.join(TEST_DIR, "owner", "nodes", "new-notes", "node.json")), false);
    await assert.rejects(
      service.addNode("owner", "root", { id: "fake-note", label: "Fake note", note_uid: NOTE_UID }),
      /addNoteNode/,
    );
    await assert.rejects(service.addHtmlFile("owner", "area-notes", "area-notes.html", "<p>page</p>"), /cannot receive HTML pages/);
    assert.equal(await fse.pathExists(path.join(TEST_DIR, "owner", "nodes", "area-notes", "area-notes.html")), false);
  });

  void it("clones a note with a new UID and independent Markdown/assets, and rolls back a broken note clone", async () => {
    const service = new MapService(TEST_DIR);
    await service.initUser("owner", [{ id: "math", label: "Math" }]);
    await service.addNoteNode("owner", "math", {
      id: "area-notes",
      label: "Area notes",
      node_type: "page:note",
      note_uid: NOTE_UID,
    });

    const imageBytes = await fse.readFile(new URL("../../../frontend/e2e/fixtures/notes/math/assets/triangle.png", import.meta.url));
    const imageSha = sha256Hex(imageBytes);
    const assetPath = noteManagedAssetPath(imageSha, "image/png");
    const markdown = `## Clone me\n\n![triangle](${assetPath})\n`;
    const sourceDir = path.join(TEST_DIR, "owner", "nodes", "area-notes");
    await fse.ensureDir(path.join(sourceDir, "assets"));
    await fse.writeFile(path.join(sourceDir, "note.md"), markdown, "utf8");
    await fse.writeFile(path.join(sourceDir, "assets", `${imageSha}.png`), imageBytes);

    const result = await service.cloneSubtree("owner", "area-notes", "math");
    const clonedId = result.idMap["area-notes"];
    assert.ok(clonedId && clonedId !== "area-notes");
    const clonedNode = await service.readNode("owner", clonedId);
    assert.equal(clonedNode.node_type, "page:note");
    assert.ok(clonedNode.note_uid);
    assert.notEqual(clonedNode.note_uid, NOTE_UID);
    const clonedDir = path.join(TEST_DIR, "owner", "nodes", clonedId);
    assert.equal(await fse.readFile(path.join(clonedDir, "note.md"), "utf8"), markdown);
    assert.deepEqual(
      await fse.readFile(path.join(clonedDir, "assets", `${imageSha}.png`)),
      imageBytes,
    );
    const clonedParent = await service.readNode("owner", "math");
    assert.ok(clonedParent.children.includes(clonedId));

    // The copy is independent: removing the source directory does not affect it.
    await fse.remove(sourceDir);
    assert.equal(await fse.pathExists(path.join(clonedDir, "note.md")), true);
    assert.equal(await fse.pathExists(path.join(clonedDir, "assets", `${imageSha}.png`)), true);

    await service.addNoteNode("owner", "math", {
      id: "broken-note",
      label: "Broken note",
      node_type: "page:note",
      note_uid: "f0fcfca0-ecfc-4ff8-a084-73aeb6118ed2",
    });
    const beforeMap = await service.readFullMap("owner");
    const beforeDirs = (await fse.readdir(path.join(TEST_DIR, "owner", "nodes"))).sort();
    await assert.rejects(
      () => service.cloneSubtree("owner", "broken-note", "math"),
      /note\.md|missing|缺/,
    );
    const afterMap = await service.readFullMap("owner");
    assert.deepEqual(Object.keys(afterMap.nodes).sort(), Object.keys(beforeMap.nodes).sort());
    assert.deepEqual(afterMap.nodes["math"].children, beforeMap.nodes["math"].children);
    assert.deepEqual((await fse.readdir(path.join(TEST_DIR, "owner", "nodes"))).sort(), beforeDirs);
  });
});
