import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import fse from "fs-extra";
import AdmZip from "adm-zip";
import type { KnowledgeNode } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import { ShareService } from "./share-service.js";
import { CURRENT_FORMAT_VERSION } from "./share-migrators.js";
import { LearningPlanService } from "./learning-plan-service.js";
import { noteManagedAssetPath, sha256Hex } from "./notes/note-assets.js";

const TEST_DIR = path.join(process.cwd(), "data-test-share-notes");
const USER = "user1";
const subjects = [{ id: "math", label: "Math" }];

describe("ShareService note packages (ZIP format v4)", () => {
  let mapService: MapService;
  let shareService: ShareService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    shareService = new ShareService(mapService);
    await mapService.initUser(USER, subjects);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  async function addNoteFixture(
    noteId = "area-notes",
    noteUid = randomUUID(),
  ): Promise<{
    noteUid: string;
    markdown: string;
    red: Buffer;
    sha: string;
    assetPath: string;
  }> {
    await mapService.addNoteNode(USER, "math", {
      id: noteId,
      label: "Area notes",
      node_type: "page:note",
      note_uid: noteUid,
    });
    const red = await fse.readFile(
      new URL("../../../frontend/e2e/fixtures/notes/math/assets/triangle.png", import.meta.url),
    );
    const sha = sha256Hex(red);
    const assetPath = noteManagedAssetPath(sha, "image/png");
    const missingPath = `./assets/${"b".repeat(64)}.png`;
    const markdown = `# Share note\n\n![red](${assetPath})\n\n![missing](${missingPath})\n\n![remote](https://example.com/x.png)\n`;
    const noteDir = mapService.nodeDir(USER, noteId);
    await fse.ensureDir(path.join(noteDir, "assets"));
    await fse.writeFile(path.join(noteDir, "note.md"), markdown, "utf8");
    await fse.writeFile(path.join(noteDir, assetPath.replace(/^\.\//, "")), red);
    return { noteUid, markdown, red, sha, assetPath };
  }

  it("exports a v4 note package and imports it with a fresh UID, bytes, and preview/result stats", async () => {
    const fixture = await addNoteFixture();
    const runtimeDir = path.join(TEST_DIR, USER, ".kw-notes");
    await fse.outputFile(
      path.join(runtimeDir, "proposals", `${randomUUID()}.json`),
      JSON.stringify({ proposalId: randomUUID(), status: "pending" }),
    );
    await fse.outputFile(
      path.join(runtimeDir, "staging", "area-notes", "uid", "secret-upload.bin"),
      "private",
    );
    const zipBuffer = await shareService.exportSubtree(USER, "area-notes");
    const zip = new AdmZip(zipBuffer);
    assert.equal(
      zip.getEntries().some((entry) => (
        entry.entryName.includes(".kw-notes")
        || entry.entryName.includes("secret-upload")
        || entry.entryName.includes("proposals")
      )),
      false,
    );
    const manifest = JSON.parse(
      zip.getEntry("manifest.json")!.getData().toString("utf-8"),
    ) as {
      format_version: number;
      notes: Array<Record<string, unknown>>;
    };
    assert.equal(manifest.format_version, CURRENT_FORMAT_VERSION);
    assert.equal(manifest.notes.length, 1);
    const noteEntry = manifest.notes[0]!;
    assert.equal(noteEntry.node_id, "area-notes");
    assert.equal(noteEntry.markdown_sha256, sha256Hex(Buffer.from(fixture.markdown, "utf-8")));
    assert.equal(noteEntry.markdown_bytes, Buffer.byteLength(fixture.markdown, "utf-8"));
    assert.deepEqual(noteEntry.assets, [{
      path: fixture.assetPath,
      byte_length: fixture.red.length,
      sha256: fixture.sha,
    }]);
    assert.equal(noteEntry.missing_asset_count, 1);
    assert.equal(noteEntry.external_image_count, 1);
    assert.ok(zip.getEntry("nodes/area-notes/note.md"));
    assert.ok(zip.getEntry(`nodes/area-notes/assets/${fixture.sha}.png`));

    const parsed = await shareService.parsePackage(zipBuffer);
    const parsedEntry = parsed.nodes.get("area-notes");
    assert.equal(parsedEntry?.note?.notePackage.markdown, fixture.markdown);
    assert.ok(parsedEntry?.note?.assets.has(fixture.assetPath));

    const preview = await shareService.previewImport(USER, zipBuffer);
    assert.equal(preview.note_count, 1);
    assert.equal(preview.note_asset_count, 1);
    assert.equal(preview.missing_note_assets, 1);
    assert.equal(preview.external_note_images, 1);

    const imported = await shareService.forkSubtree(USER, zipBuffer, "root");
    assert.equal(imported.note_count, 1);
    assert.equal(imported.note_asset_count, 1);
    assert.equal(imported.missing_note_assets, 1);
    assert.equal(imported.external_note_images, 1);
    const importedId = imported.id_map["area-notes"]!;
    assert.notEqual(importedId, "area-notes");
    const importedNode = await mapService.readNode(USER, importedId) as KnowledgeNode & {
      note_uid?: string;
    };
    assert.equal(importedNode.node_type, "page:note");
    assert.ok(importedNode.note_uid && importedNode.note_uid !== fixture.noteUid);
    const importedDir = mapService.nodeDir(USER, importedId);
    assert.equal(await fse.readFile(path.join(importedDir, "note.md"), "utf-8"), fixture.markdown);
    assert.deepEqual(
      await fse.readFile(path.join(importedDir, fixture.assetPath.replace(/^\.\//, ""))),
      fixture.red,
    );
    assert.equal(
      await fse.pathExists(path.join(mapService.nodeDir(USER, "area-notes"), "note.md")),
      true,
    );
  });

  it("remaps note Markdown links on import and reports out-of-package links", async () => {
    await addNoteFixture();
    await mapService.addNoteNode(USER, "math", {
      id: "area-notes-b",
      label: "Area notes B",
      node_type: "page:note",
      note_uid: randomUUID(),
    });
    const body = [
      "[explicit](/api/users/user1/maps/map-x/pages/area-notes/note.md#s)",
      "[legacy](/api/pages/user1/area-notes/note.md?x=1)",
      "[direct](./area-notes#dh)",
      "[ghost](/api/pages/user1/ghost/note.md)",
      "[external](https://example.com/a)",
      "`[code](/api/pages/user1/area-notes)`",
    ].join("\n");
    await fse.writeFile(
      path.join(mapService.nodeDir(USER, "area-notes-b"), "note.md"),
      body,
      "utf8",
    );
    const zipBuffer = await shareService.exportSubtree(USER, "root");
    const preview = await shareService.previewImport(USER, zipBuffer);
    assert.ok(preview.external_refs?.includes("ghost"));
    const imported = await shareService.forkSubtree(USER, zipBuffer, "root");
    const mappedA = imported.id_map["area-notes"]!;
    const mappedB = imported.id_map["area-notes-b"]!;
    const importedBody = await fse.readFile(
      path.join(mapService.nodeDir(USER, mappedB), "note.md"),
      "utf8",
    );
    assert.match(importedBody, new RegExp(`/api/users/user1/maps/map-x/pages/${mappedA}/note\\.md#s`));
    assert.match(importedBody, new RegExp(`/api/pages/user1/${mappedA}/note\\.md\\?x=1`));
    assert.match(importedBody, new RegExp(`\\./${mappedA}#dh`));
    assert.match(importedBody, /\/api\/pages\/user1\/ghost\/note\.md/);
    assert.match(importedBody, /https:\/\/example\.com\/a/);
    assert.match(importedBody, /`\[code\]\(\/api\/pages\/user1\/area-notes\)`/);
  });

  it("previews export stats/digest from the same package and rejects a stale confirmation digest", async () => {
    await addNoteFixture();
    const preview = await shareService.previewExport(USER, "area-notes");
    assert.equal(preview.root_id, "area-notes");
    assert.equal(preview.link_mode, "keep");
    assert.equal(preview.node_count, 1);
    assert.equal(preview.html_count, 0);
    assert.equal(preview.note_count, 1);
    assert.equal(preview.note_asset_count, 1);
    assert.equal(preview.missing_note_assets, 1);
    assert.equal(preview.external_note_images, 1);
    assert.equal(preview.link_count, 0);
    assert.equal(preview.entry_count, 4);
    assert.match(preview.package_digest, /^[a-f0-9]{64}$/);
    const first = await shareService.exportSubtree(USER, "area-notes", {
      expectedDigest: preview.package_digest,
    });
    assert.ok(first.byteLength > 0);
    const secondPreview = await shareService.previewExport(USER, "area-notes");
    assert.equal(secondPreview.package_digest, preview.package_digest);
    const fullPreview = await shareService.previewExport(USER, "root");
    assert.equal(fullPreview.root_id, "root");
    assert.equal(fullPreview.note_count, 1);

    await fse.appendFile(
      path.join(mapService.nodeDir(USER, "area-notes"), "note.md"),
      "\nedited after preview\n",
      "utf8",
    );
    const changedPreview = await shareService.previewExport(USER, "area-notes");
    assert.notEqual(changedPreview.package_digest, preview.package_digest);
    await assert.rejects(
      () => shareService.exportSubtree(USER, "area-notes", {
        expectedDigest: preview.package_digest,
      }),
      /导出内容已变化/,
    );
  });

  it("round-trips a note page through plan-with-pages export and plan import with a fresh UID", async () => {
    const fixture = await addNoteFixture();
    const planService = new LearningPlanService(mapService, {
      nowFn: () => "2026-12-16T00:00:00.000Z",
      idGen: () => "plan-note-roundtrip",
    });
    const plan = await planService.createPlan(USER, {
      goal: "学习笔记页",
      goal_concept: "笔记页",
      overview: { purpose: "测试", status: "pending" },
      prerequisites: [],
      concepts: [{
        id: "c1",
        parent_id: null,
        concept: "笔记页",
        mastery: "unknown",
        is_prerequisite: false,
        depends_on: [],
        status: "pending",
        node_id: "area-notes",
        tasks: [],
      }],
      applications: [],
      extensions: [],
    });
    const exported = await shareService.exportSubtreePlan(USER, plan.id, true);
    assert.equal(exported.downgraded, false);
    const planPreview = await shareService.previewPlanExport(USER, plan.id, true);
    assert.equal(planPreview.plan_id, plan.id);
    assert.equal(planPreview.with_pages, true);
    assert.equal(planPreview.page_count, 1);
    assert.equal(planPreview.dead_links, 0);
    assert.equal(planPreview.downgraded, false);
    assert.equal(planPreview.note_count, 1);
    assert.match(planPreview.package_digest, /^[a-f0-9]{64}$/);
    const exportedAgain = await shareService.exportSubtreePlan(USER, plan.id, true, {
      expectedDigest: planPreview.package_digest,
    });
    assert.ok(exportedAgain.buffer.byteLength > 0);
    assert.equal(
      (await shareService.previewPlanExport(USER, plan.id, true)).package_digest,
      planPreview.package_digest,
    );
    const preview = await shareService.previewPlanImport(USER, exported.buffer, {
      parent_id: "root",
    });
    assert.equal(preview.note_count, 1);
    assert.equal(preview.note_asset_count, 1);
    assert.equal(preview.missing_note_assets, 1);
    assert.equal(preview.external_note_images, 1);
    const imported = await shareService.importPlanPackage(USER, exported.buffer, "root");
    const newId = imported.id_map["area-notes"]!;
    assert.notEqual(newId, "area-notes");
    const importedNode = await mapService.readNode(USER, newId) as KnowledgeNode & { note_uid?: string };
    assert.equal(importedNode.node_type, "page:note");
    assert.ok(importedNode.note_uid && importedNode.note_uid !== fixture.noteUid);
    assert.equal(importedNode.parent, imported.container_id);
    const importedDir = mapService.nodeDir(USER, newId);
    assert.equal(await fse.readFile(path.join(importedDir, "note.md"), "utf-8"), fixture.markdown);
    assert.deepEqual(
      await fse.readFile(path.join(importedDir, fixture.assetPath.replace(/^\.\//, ""))),
      fixture.red,
    );
    await fse.appendFile(path.join(mapService.nodeDir(USER, "area-notes"), "note.md"), "\nupdated\n", "utf8");
    await assert.rejects(
      () => shareService.exportSubtreePlan(USER, plan.id, true, {
        expectedDigest: planPreview.package_digest,
      }),
      /导出内容已变化/,
    );
  });

  it("keeps a link to a note and remaps its target on full-map import", async () => {
    await addNoteFixture();
    await mapService.addLinkNode(USER, "math", {
      id: "area-link",
      label: "Area link",
      link_target: "area-notes",
    });
    const zipBuffer = await shareService.exportSubtree(USER, "root");
    const imported = await shareService.forkSubtree(USER, zipBuffer, "root");
    const newNoteId = imported.id_map["area-notes"]!;
    const newLinkId = imported.id_map["area-link"]!;
    assert.notEqual(newLinkId, "area-link");
    const link = await mapService.readNode(USER, newLinkId);
    assert.equal(link.link_target, newNoteId);
    const fullMap = await mapService.readFullMap(USER);
    assert.equal(fullMap.nodes[newLinkId]?.has_note, true);
    assert.equal(fullMap.nodes[newLinkId]?.note_uid, fullMap.nodes[newNoteId]?.note_uid);
  });

  it("materializes a link to a note as an independent new-UID note and skeleton drops note bytes", async () => {
    const fixture = await addNoteFixture();
    await fse.appendFile(
      path.join(mapService.nodeDir(USER, "area-notes"), "note.md"),
      [
        "",
        "[self](/api/pages/user1/area-notes/note.md)",
        "[self-explicit](/api/users/user1/maps/map-x/pages/area-notes/note.md)",
        "",
      ].join("\n"),
      "utf8",
    );
    await mapService.addLinkNode(USER, "math", {
      id: "area-link",
      label: "Area link",
      link_target: "area-notes",
    });

    const materializedZip = await shareService.exportSubtree(USER, "area-link", {
      linkMode: "materialize",
    });
    const zip = new AdmZip(materializedZip);
    const manifest = JSON.parse(
      zip.getEntry("manifest.json")!.getData().toString("utf-8"),
    ) as {
      notes: Array<{ node_id: string; assets: Array<{ path: string }> }>;
      materialized_ids?: string[];
    };
    assert.deepEqual(manifest.materialized_ids, ["area-link"]);
    assert.equal(manifest.notes.length, 1);
    assert.equal(manifest.notes[0]!.node_id, "area-link");
    assert.equal(manifest.notes[0]!.assets[0]!.path, fixture.assetPath);
    const nodeJson = JSON.parse(
      zip.getEntry("nodes/area-link/node.json")!.getData().toString("utf-8"),
    ) as { node_type?: string; note_uid?: string; link_target?: string | null };
    assert.equal(nodeJson.node_type, "page:note");
    assert.equal(nodeJson.link_target, null);
    assert.ok(nodeJson.note_uid && nodeJson.note_uid !== fixture.noteUid);
    assert.ok(zip.getEntry("nodes/area-link/note.md"));
    assert.ok(zip.getEntry(`nodes/area-link/assets/${fixture.sha}.png`));
    const materializedBody = zip.getEntry("nodes/area-link/note.md")!.getData().toString("utf-8");
    assert.match(materializedBody, /\/api\/pages\/user1\/area-link\/note\.md/);
    assert.match(materializedBody, /\/api\/users\/user1\/maps\/map-x\/pages\/area-link\/note\.md/);
    const parsed = await shareService.parsePackage(materializedZip);
    assert.ok(parsed.nodes.get("area-link")?.note);

    const skeletonZip = await shareService.exportSubtree(USER, "area-link", {
      linkMode: "skeleton",
    });
    const skeleton = new AdmZip(skeletonZip);
    const skeletonManifest = JSON.parse(
      skeleton.getEntry("manifest.json")!.getData().toString("utf-8"),
    ) as { notes: unknown[]; skeleton_ids?: string[] };
    assert.deepEqual(skeletonManifest.skeleton_ids, ["area-link"]);
    assert.deepEqual(skeletonManifest.notes, []);
    assert.equal(skeleton.getEntry("nodes/area-link/note.md"), null);
    assert.equal(
      skeleton.getEntry(`nodes/area-link/assets/${fixture.sha}.png`),
      null,
    );
  });

  it("rejects tampered note bytes, missing/extra assets, duplicate paths, traversal, and legacy note packages", async () => {
    const fixture = await addNoteFixture();
    const zipBuffer = await shareService.exportSubtree(USER, "area-notes");
    const assetName = `nodes/area-notes/assets/${fixture.sha}.png`;
    const readEntries = (buffer: Buffer): Array<{ name: string; data: Buffer }> =>
      new AdmZip(buffer)
        .getEntries()
        .filter((entry) => !entry.isDirectory)
        .map((entry) => ({ name: entry.entryName, data: entry.getData() }));
    const buildZip = (entries: Array<{ name: string; data: Buffer }>): Buffer => {
      const output = new AdmZip();
      for (const entry of entries) output.addFile(entry.name, entry.data);
      return output.toBuffer();
    };
    const entries = readEntries(zipBuffer);

    const tampered = entries.map((entry) => entry.name === assetName
      ? { ...entry, data: Buffer.from("different image bytes") }
      : entry);
    await assert.rejects(
      () => shareService.parsePackage(buildZip(tampered)),
      /图片摘要或字节数与清单不一致/,
    );

    const missing = entries.filter((entry) => entry.name !== assetName);
    await assert.rejects(
      () => shareService.parsePackage(buildZip(missing)),
      /缺少清单声明的图片/,
    );

    const extra = [...entries, {
      name: "nodes/area-notes/assets/extra.png",
      data: fixture.red,
    }];
    await assert.rejects(
      () => shareService.parsePackage(buildZip(extra)),
      /未列入清单的图片/,
    );

    const duplicateSeed = new AdmZip();
    duplicateSeed.addFile("nodes/x/note.md", Buffer.from("a"));
    duplicateSeed.addFile("nodes/y/note.md", Buffer.from("b"));
    const duplicate = Buffer.from(
      duplicateSeed.toBuffer().toString("latin1").split("nodes/y/note.md").join("nodes/x/note.md"),
      "latin1",
    );
    await assert.rejects(
      () => shareService.parsePackage(duplicate),
      /重复路径/,
    );

    const traversalSeed = new AdmZip();
    traversalSeed.addFile("aa/evil.txt", Buffer.from("x"));
    const traversal = Buffer.from(
      traversalSeed.toBuffer().toString("latin1").split("aa/evil.txt").join("../evil.txt"),
      "latin1",
    );
    await assert.rejects(
      () => shareService.parsePackage(traversal),
      /非法路径/,
    );

    const manifestEntry = entries.find((entry) => entry.name === "manifest.json")!;
    const legacyManifest = JSON.parse(manifestEntry.data.toString("utf-8")) as {
      format_version: number;
      notes?: unknown[];
    };
    legacyManifest.format_version = 3;
    delete legacyManifest.notes;
    const legacy = entries.map((entry) => entry.name === "manifest.json"
      ? { ...entry, data: Buffer.from(JSON.stringify(legacyManifest)) }
      : entry);
    await assert.rejects(
      () => shareService.parsePackage(buildZip(legacy)),
      /未列入 notes 清单/,
    );

    const futureManifest = JSON.parse(manifestEntry.data.toString("utf-8")) as {
      format_version: number;
    };
    futureManifest.format_version = CURRENT_FORMAT_VERSION + 1;
    const future = entries.map((entry) => entry.name === "manifest.json"
      ? { ...entry, data: Buffer.from(JSON.stringify(futureManifest)) }
      : entry);
    await assert.rejects(
      () => shareService.parsePackage(buildZip(future)),
      /format_version .* not supported/,
    );
  });
});
