import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import AdmZip from "adm-zip";
import { MapService } from "./map-service.js";
import { ShareService, remapHtmlUrls, topologicalSort } from "./share-service.js";
import { upgradeManifest, CURRENT_FORMAT_VERSION } from "./share-migrators.js";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import type { ShareZipManifest } from "@knowledge-world/shared";
import type { WrongBookFile } from "@knowledge-world/shared";
import type { QuizEvaluationFile } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-share-service");

describe("share-migrators", () => {
  it("upgradeManifest parses v1 manifest", () => {
    const raw = {
      format_version: 1,
      data_version: 5,
      root_id: "math",
      exported_at: "2025-01-01T00:00:00Z",
    };
    const result = upgradeManifest(raw);
    // v1 to v2 to v3 migration supplies the package kind and advances the manifest format.
    assert.equal(result.format_version, CURRENT_FORMAT_VERSION);
    assert.equal(result.kind, "subtree");
    assert.equal(result.root_id, "math");
  });

  it("upgradeManifest defaults format_version to 1 when missing", () => {
    const raw = { data_version: 5, root_id: "math", exported_at: "2025-01-01T00:00:00Z" };
    const result = upgradeManifest(raw);
    // 缺字段按 v1 处理，再走同一条迁移链升到当前版本
    assert.equal(result.format_version, CURRENT_FORMAT_VERSION);
    assert.equal(result.kind, "subtree");
  });

  it("upgradeManifest rejects future version", () => {
    const raw = { format_version: 99, root_id: "x", exported_at: "2025-01-01T00:00:00Z" };
    assert.throws(() => upgradeManifest(raw), /format_version 99 not supported/);
  });
});

describe("ShareService (ZIP)", () => {
  let mapService: MapService;
  let shareService: ShareService;

  const subjects = [
    { id: "math", label: "数学" },
    { id: "chinese", label: "语文" },
  ];

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    shareService = new ShareService(mapService);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("exportSubtree packs a node with HTML content into a ZIP", async () => {
    await mapService.initUser("user1", subjects);
    await mapService.addNode("user1", "math", {
      id: "algebra", label: "代数", parent: "math", children: [],
      status: "unvisited", relations: [], tags: [], html_files: [],
      node_type: "knowledge", level: "general",
    });
    await mapService.addHtmlFile("user1", "algebra", "algebra.html", "<h1>代数</h1>");

    const zipBuffer = await shareService.exportSubtree("user1", "algebra");
    assert.ok(Buffer.isBuffer(zipBuffer));
    assert.equal(zipBuffer[0], 0x50, "ZIP should start with PK signature");

    const pkg = await shareService.parsePackage(zipBuffer);
    assert.equal(pkg.manifest.root_id, "algebra");
    assert.ok(pkg.nodes.get("algebra"));
    assert.equal(pkg.nodes.get("algebra")!.node.label, "代数");
    assert.equal(pkg.nodes.get("algebra")!.htmlFiles.get("algebra.html"), "<h1>代数</h1>");
    assert.equal(pkg.manifest.format_version, CURRENT_FORMAT_VERSION);
  });

  it("exportSubtree packs subtree including children", async () => {
    await mapService.initUser("user1", subjects);
    await mapService.addNode("user1", "math", {
      id: "algebra", label: "代数", parent: "math", children: ["linear-algebra"],
      status: "unvisited", relations: [], tags: [], html_files: [],
      node_type: "knowledge", level: "general",
    });
    await mapService.addNode("user1", "algebra", {
      id: "linear-algebra", label: "线性代数", parent: "algebra", children: [],
      status: "unvisited", relations: [], tags: [], html_files: [],
      node_type: "knowledge", level: "general",
    });

    const zipBuffer = await shareService.exportSubtree("user1", "algebra");
    const pkg = await shareService.parsePackage(zipBuffer);

    assert.equal(pkg.manifest.root_id, "algebra");
    assert.ok(pkg.nodes.get("algebra"));
    assert.ok(pkg.nodes.get("linear-algebra"));
    assert.equal(pkg.nodes.size, 2);
  });

  it("exportSubtree throws for non-existent node", async () => {
    await mapService.initUser("user1", subjects);
    await assert.rejects(
      () => shareService.exportSubtree("user1", "nonexistent"),
      /node nonexistent not found/,
    );
  });

  it("exportSubtree with root delegates to full-map export", async () => {
    await mapService.initUser("user1", subjects);
    await mapService.addNode("user1", "math", {
      id: "algebra", label: "代数", parent: "math", children: [],
      status: "unvisited", relations: [], tags: [], html_files: [],
      node_type: "knowledge", level: "general",
    });

    const zipBuffer = await shareService.exportSubtree("user1", "root");
    const pkg = await shareService.parsePackage(zipBuffer);

    assert.equal(pkg.manifest.root_id, "root");
    assert.deepEqual(pkg.manifest.root_ids, ["math", "chinese"]);
    assert.ok(pkg.nodes.get("math"));
    assert.ok(pkg.nodes.get("chinese"));
    assert.ok(pkg.nodes.get("algebra"));
  });

  it("export omits learner mastery files, viz, and personal guidance", async () => {
    await mapService.initUser("user1", subjects);
    await mapService.addNode("user1", "math", {
      id: "optics", label: "光学", parent: "math", children: [],
      status: "unvisited", relations: [], tags: [], html_files: [],
      node_type: "knowledge", level: "general",
    });
    await mapService.addHtmlFile("user1", "optics", "optics.html", "<h1>光学</h1>");
    const guidance = {
      words: [{ text: "Review", message: "learner-private-guidance" }],
      generated_at: "2026-01-01T00:00:00.000Z",
      generated_for: {
        status: "mastered",
        mastery: "learner-private-mastery",
        last_topic: "slope",
        child_count: 1,
        child_status_distribution: { unvisited: 0, need_review: 1, mastered: 0 },
        weak_concepts: ["learner-private-weak-concept"],
        latest_score: 42,
        node_type: "page:intro",
      },
    };
    const opticsNodePath = path.join(mapService.nodeDir("user1", "optics"), "node.json");
    const opticsNode = await fse.readJson(opticsNodePath);
    opticsNode.guidance = guidance;
    await fse.writeJson(opticsNodePath, opticsNode, { spaces: 2 });
    // Create per-user / deprecated files that must NOT be exported.
    const nodeDir = mapService.nodeDir("user1", "optics");
    await fse.writeJson(path.join(nodeDir, "mastery.json"), { mastery: "mastered", quiz_count: 9 });
    const vizDir = path.join(nodeDir, "viz");
    await fse.ensureDir(vizDir);
    await fse.writeFile(path.join(vizDir, "reflection.html"), "<h1>反射</h1>");

    const zipBuffer = await shareService.exportSubtree("user1", "optics");
    const rawNode = JSON.parse(
      new AdmZip(zipBuffer).getEntry("nodes/optics/node.json")!.getData().toString("utf-8"),
    ) as { guidance?: unknown };
    assert.equal(rawNode.guidance, null, "ZIP export must clear learner-specific guidance");
    assert.ok(!JSON.stringify(rawNode).includes("learner-private"), "ZIP must not disclose guidance details");
    const pkg = await shareService.parsePackage(zipBuffer);
    assert.equal(pkg.nodes.get("optics")!.node.guidance, null);

    assert.equal(pkg.nodes.get("optics")!.htmlFiles.get("optics.html"), "<h1>光学</h1>");
    // No viz file leaked through
    assert.equal(pkg.nodes.get("optics")!.htmlFiles.get("viz/reflection.html"), undefined);
    // The parsed node (from disk node.json) never carried mastery
    assert.equal(pkg.nodes.get("optics")!.node.mastery, undefined);
  });

  it("previewImport returns correct metadata", async () => {
    await mapService.initUser("user1", subjects);
    const zipBuffer = await makePackage({
      root_id: "physics",
      nodes: [
        { node: mkNode("physics", "物理", { children: ["mechanics"] }), html: {} },
        { node: mkNode("mechanics", "力学", { parent: "physics" }), html: { "mechanics.html": "<h1>力学</h1>" } },
      ],
    });

    const preview = await shareService.previewImport("user1", zipBuffer);

    assert.equal(preview.root_label, "物理");
    assert.equal(preview.node_count, 2);
    assert.equal(preview.html_count, 1);
    assert.equal(preview.conflicts.length, 0);
  });

  it("previewImport detects ID conflicts", async () => {
    await mapService.initUser("user1", subjects);
    const zipBuffer = await makePackage({
      root_id: "math",
      nodes: [{ node: mkNode("math", "数学", {}), html: {} }],
    });

    const preview = await shareService.previewImport("user1", zipBuffer);

    assert.equal(preview.conflicts.length, 1);
    assert.ok(preview.conflicts.includes("math"));
    assert.ok(preview.proposed_id_map["math"]);
    assert.notEqual(preview.proposed_id_map["math"], "math");
  });

  it("forkSubtree imports nodes and HTML", async () => {
    await mapService.initUser("user1", subjects);
    const zipBuffer = await makePackage({
      root_id: "physics",
      nodes: [
        { node: mkNode("physics", "物理", { children: ["mechanics"], status: "mastered" }), html: {} },
        { node: mkNode("mechanics", "力学", { parent: "physics", html_files: ["mechanics.html"] }), html: { "mechanics.html": "<h1>力学</h1>" } },
      ],
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root");

    assert.equal(result.imported_count, 2);
    assert.equal(result.html_count, 1);
    assert.ok(result.id_map["physics"]);
    assert.ok(result.id_map["mechanics"]);

    const fullMap = await mapService.readFullMap("user1");
    const importedPhysicsId = result.id_map["physics"];
    assert.ok(fullMap.nodes[importedPhysicsId]);
    assert.equal(fullMap.nodes[importedPhysicsId].label, "物理");
    assert.equal(fullMap.nodes[importedPhysicsId].status, "unvisited");
  });

  it("forkSubtree resolves ID conflicts", async () => {
    await mapService.initUser("user1", subjects);
    const zipBuffer = await makePackage({
      root_id: "math",
      nodes: [{ node: mkNode("math", "新数学", {}), html: {} }],
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root");

    assert.notEqual(result.id_map["math"], "math");
    assert.ok(result.id_map["math"].startsWith("math-"));
  });

  it("conflict-resolved IDs must not contain digits", async () => {
    await mapService.initUser("user1", subjects);
    const zipBuffer = await makePackage({
      root_id: "math",
      nodes: [{ node: mkNode("math", "新数学", {}), html: {} }],
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root");
    const newId = result.id_map["math"];

    // The conflict-resolved ID must match the NODE_ID_RE pattern.
    // Uses n-prefixed numeric suffixes: "math-n2" (each segment starts with letter).
    assert.ok(/^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/.test(newId), `conflict-resolved ID "${newId}" must match NODE_ID_RE`);
    assert.ok(newId.startsWith("math-"), `conflict-resolved ID "${newId}" should start with "math-"`);
  });

  it("forkSubtree: 包内两个 id sanitize 后互撞 ⇒ 逐条分配互不覆盖（回归：按值建表会塌成同一 id）", async () => {
    // "Page A"（大写+空格）与 "page-a" sanitize 后都是 page-a：按值建表会让两者塌成同一最终 id，
    // 后写覆盖先写。resolveNodeIdMap 改逐条顺序分配后，第二个应拿到 -n2。
    await mapService.initUser("user1", subjects);
    const zipBuffer = await makePackage({
      root_id: "Page A",
      nodes: [
        { node: mkNode("Page A", "大写页", {}), html: { "a.html": "<h1>大写</h1>" } },
        { node: mkNode("page-a", "小写页", {}), html: {} },
      ],
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root");

    const resolved = Object.values(result.id_map);
    assert.equal(new Set(resolved).size, resolved.length, `sanitize 互撞的 id 必须解出不同最终编号，实际 ${JSON.stringify(resolved)}`);
    for (const id of resolved) {
      assert.match(id, /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/, `${id} 应满足 NODE_ID_RE`);
      assert.ok(
        await fse.pathExists(path.join(TEST_DIR, "user1", "nodes", id, "node.json")),
        `${id} 应有 node.json 落盘（不得互相覆盖）`,
      );
    }
  });

  it("forkSubtree applies id_prefix", async () => {
    await mapService.initUser("user1", subjects);
    const zipBuffer = await makePackage({
      root_id: "physics",
      nodes: [{ node: mkNode("physics", "物理", {}), html: {} }],
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root", { id_prefix: "shared-" });

    assert.equal(result.id_map["physics"], "shared-physics");
  });

  it("forkSubtree resets status to unvisited and strips mastery", async () => {
    await mapService.initUser("user1", subjects);
    const zipBuffer = await makePackage({
      root_id: "physics",
      nodes: [{ node: mkNode("physics", "物理", { status: "mastered" }), html: {} }],
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root");
    const fullMap = await mapService.readFullMap("user1");
    const importedId = result.id_map["physics"];

    assert.equal(fullMap.nodes[importedId].status, "unvisited");
    assert.equal(fullMap.nodes[importedId].mastery, undefined);
  });

  it("imports legacy ZIP packages without carrying learner-specific guidance", async () => {
    await mapService.initUser("user1", subjects);
    const legacyNode = {
      ...mkNode("legacy", "Legacy", {}),
      guidance: {
        words: [{ text: "Review", message: "legacy-private-guidance" }],
        generated_at: "2026-01-01T00:00:00.000Z",
        generated_for: {
          status: "mastered",
          mastery: "legacy-private-mastery",
          last_topic: "slope",
          child_count: 0,
          child_status_distribution: { unvisited: 0, need_review: 0, mastered: 0 },
          weak_concepts: ["legacy-private-weak-concept"],
          latest_score: 17,
          node_type: "knowledge",
        },
      },
    };
    const oldZip = await makePackage({
      root_id: "legacy",
      format_version: 2,
      nodes: [{ node: legacyNode, html: {} }],
    });

    const result = await shareService.forkSubtree("user1", oldZip, "root");
    const imported = await mapService.readNode("user1", result.id_map["legacy"]!);

    assert.equal(imported.guidance, null);
  });

  it("round-trip: export then import into different parent", async () => {
    await mapService.initUser("user1", subjects);
    await mapService.addNode("user1", "math", {
      id: "algebra", label: "代数", parent: "math", children: [],
      status: "unvisited", relations: [], tags: [], html_files: [],
      node_type: "knowledge", level: "general",
    });
    await mapService.addHtmlFile("user1", "algebra", "algebra.html", "<h1>代数</h1>");

    const exported = await shareService.exportSubtree("user1", "algebra");
    const result = await shareService.forkSubtree("user1", exported, "chinese");

    assert.equal(result.imported_count, 1);
    assert.equal(result.html_count, 1);

    const fullMap = await mapService.readFullMap("user1");
    const importedId = result.id_map["algebra"];
    assert.ok(fullMap.nodes[importedId]);
    assert.equal(fullMap.nodes[importedId].label, "代数");
    assert.equal(fullMap.nodes[importedId].parent, "chinese");
  });

  it("forkSubtree remaps inter-node URLs in HTML when node ID changes", async () => {
    await mapService.initUser("user1", subjects);
    const zipBuffer = await makePackage({
      root_id: "math",
      nodes: [{
        node: mkNode("math", "数学", { html_files: ["math.html"] }),
        html: { "math.html": '<a href="/api/pages/user1/math/section">link</a>' },
      }],
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root");
    const newId = result.id_map["math"];
    assert.notEqual(newId, "math", "ID should have been remapped due to conflict");

    const nodeDir = mapService.nodeDir("user1", newId);
    const mainHtml = await fse.readFile(path.join(nodeDir, "math.html"), "utf-8");
    assert.ok(
      mainHtml.includes(`/api/pages/user1/${newId}/section`),
      `URL should point to new ID ${newId}, got: ${mainHtml}`,
    );
    assert.ok(
      !mainHtml.includes("/api/pages/user1/math/section"),
      "URL should NOT still reference old ID",
    );
  });

  it("remaps inter-node URLs for IDs with conflict-resolved suffixes", async () => {
    // After conflict resolution, IDs use n-prefixed numeric suffixes (e.g. "math-n2" not "math-2")
    // to comply with NODE_ID_RE = /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/.
    await mapService.initUser("user1", subjects);
    const zipBuffer = await makePackage({
      root_id: "math",
      nodes: [
        // math conflicts → becomes math-n2 (n-prefixed numeric suffix)
        { node: mkNode("math", "数学", { html_files: ["math.html"] }),
          html: { "math.html": '<a href="/api/pages/user1/math/section">link</a>' } },
      ],
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root");
    const newId = result.id_map["math"];
    assert.equal(newId, "math-n2");

    const nodeDir = mapService.nodeDir("user1", newId);
    const mainHtml = await fse.readFile(path.join(nodeDir, "math.html"), "utf-8");
    assert.equal(
      mainHtml, '<a href="/api/pages/user1/math-n2/section">link</a>',
      `URL with conflict-resolved ID must be rewritten, got: ${mainHtml}`,
    );
  });

  it("remapHtmlUrls unit: handles suffixed IDs and rewrites userId", () => {
    const idMap = new Map<string, string>([
      ["cat", "cat-n2"],
      ["category", "category-n3"],
      ["item1", "item-n1"],
    ]);
    const html = [
      '<a href="/api/pages/exporter/cat/x">c</a>',
      '<a href="/api/pages/exporter/category/y">s</a>',  // must not match "cat" prefix
      '<a href="/api/pages/exporter/item1/z">i</a>',
    ].join("");
    const out = remapHtmlUrls(html, idMap, "importer");
    assert.ok(out.includes("/api/pages/importer/cat-n2/x"), `cat-n2 rewrite: ${out}`);
    assert.ok(out.includes("/api/pages/importer/category-n3/y"), `category-n3 rewrite: ${out}`);
    assert.ok(out.includes("/api/pages/importer/item-n1/z"), `item-n1 rewrite: ${out}`);
    assert.ok(!out.includes("/api/pages/exporter/"), "old userId should be gone");
  });

  // --- Full-map export/import tests ---

  it("exportFullMap exports all nodes with HTML", async () => {
    await mapService.initUser("user1", subjects);
    await mapService.addNode("user1", "math", {
      id: "algebra", label: "代数", parent: "math", children: [],
      status: "unvisited", relations: [], tags: [], html_files: [],
      node_type: "knowledge", level: "general",
    });
    await mapService.addHtmlFile("user1", "algebra", "algebra.html", "<h1>代数</h1>");

    const zipBuffer = await shareService.exportFullMap("user1");
    const pkg = await shareService.parsePackage(zipBuffer);

    assert.equal(pkg.manifest.root_id, "root");
    assert.deepEqual(pkg.manifest.root_ids, ["math", "chinese"]);
    assert.ok(pkg.nodes.get("math"));
    assert.ok(pkg.nodes.get("chinese"));
    assert.ok(pkg.nodes.get("algebra"));
    assert.equal(pkg.nodes.get("algebra")!.htmlFiles.get("algebra.html"), "<h1>代数</h1>");
    // Mastery fields are never on disk node.json
    assert.equal(pkg.nodes.get("math")!.node.mastery, undefined);
  });

  it("previewImport with full-map package shows correct metadata", async () => {
    await mapService.initUser("user1", subjects);
    const zipBuffer = await makePackage({
      root_id: "root",
      root_ids: ["math", "chinese"],
      nodes: [
        { node: mkNode("math", "数学", { children: ["algebra"] }), html: {} },
        { node: mkNode("algebra", "代数", { parent: "math" }), html: { "algebra.html": "<h1>代数</h1>" } },
        { node: mkNode("chinese", "语文", {}), html: {} },
      ],
    });

    const preview = await shareService.previewImport("user1", zipBuffer);

    assert.equal(preview.root_id, "root");
    assert.ok(preview.root_ids);
    assert.equal(preview.root_ids!.length, 2);
    assert.equal(preview.root_label, "数学、语文");
    assert.equal(preview.node_count, 3);
    assert.equal(preview.html_count, 1);
  });

  it("forkSubtree with full-map package attaches all root-level nodes to parent (root)", async () => {
    await mapService.initUser("user1", subjects);
    const zipBuffer = await makePackage({
      root_id: "root",
      root_ids: ["physics", "chemistry"],
      nodes: [
        { node: mkNode("physics", "物理", { children: ["mechanics"] }), html: {} },
        { node: mkNode("mechanics", "力学", { parent: "physics" }), html: {} },
        { node: mkNode("chemistry", "化学", {}), html: {} },
      ],
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root");
    assert.equal(result.imported_count, 3);

    const fullMap = await mapService.readFullMap("user1");
    const map = await mapService.readMap("user1");

    const physicsId = result.id_map["physics"];
    const chemistryId = result.id_map["chemistry"];
    assert.ok(map.children.some((c) => c.id === physicsId), "physics should be in map.children");
    assert.ok(map.children.some((c) => c.id === chemistryId), "chemistry should be in map.children");

    const mechanicsId = result.id_map["mechanics"];
    assert.equal(fullMap.nodes[physicsId].children[0], mechanicsId);
    assert.equal(fullMap.nodes[mechanicsId].parent, physicsId);
  });

  it("forkSubtree with full-map package into non-root parent", async () => {
    await mapService.initUser("user1", subjects);
    const zipBuffer = await makePackage({
      root_id: "root",
      root_ids: ["physics"],
      nodes: [{ node: mkNode("physics", "物理", {}), html: {} }],
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "math");

    const fullMap = await mapService.readFullMap("user1");
    const physicsId = result.id_map["physics"];
    assert.equal(fullMap.nodes[physicsId].parent, "math");
    assert.ok(fullMap.nodes["math"].children.includes(physicsId));
  });

  it("forkSubtree with full-map package resets status to unvisited", async () => {
    await mapService.initUser("user1", subjects);
    const zipBuffer = await makePackage({
      root_id: "root",
      root_ids: ["physics"],
      nodes: [{ node: mkNode("physics", "物理", { status: "mastered" }), html: {} }],
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root");
    const fullMap = await mapService.readFullMap("user1");
    const importedId = result.id_map["physics"];
    assert.equal(fullMap.nodes[importedId].status, "unvisited");
  });

  it("round-trip: full export then full import into fresh user", async () => {
    await mapService.initUser("user1", subjects);
    await mapService.addNode("user1", "math", {
      id: "algebra", label: "代数", parent: "math", children: [],
      status: "unvisited", relations: [], tags: [], html_files: [],
      node_type: "knowledge", level: "general",
    });
    await mapService.addHtmlFile("user1", "algebra", "algebra.html", "<h1>代数</h1>");

    const exported = await shareService.exportFullMap("user1");

    // Import into user2 (fresh)
    await mapService.initUser("user2", [{ id: "placeholder", label: "占位" }]);
    const result = await shareService.forkSubtree("user2", exported, "root");

    assert.equal(result.imported_count, 3); // math, chinese, algebra

    const fullMap = await mapService.readFullMap("user2");
    const importedAlgebraId = result.id_map["algebra"];
    assert.ok(fullMap.nodes[importedAlgebraId]);
    assert.equal(fullMap.nodes[importedAlgebraId].label, "代数");

    const importedDir = mapService.nodeDir("user2", importedAlgebraId);
    const html = await fse.readFile(path.join(importedDir, "algebra.html"), "utf-8");
    assert.equal(html, "<h1>代数</h1>");

    // Verify parent-child relationships
    assert.equal(fullMap.nodes[importedAlgebraId].parent, result.id_map["math"]);
  });

  it("round-trip: full export then full import with ID conflicts", async () => {
    await mapService.initUser("user1", subjects);
    await mapService.addNode("user1", "math", {
      id: "algebra", label: "代数", parent: "math", children: [],
      status: "unvisited", relations: [], tags: [], html_files: [],
      node_type: "knowledge", level: "general",
    });

    await mapService.initUser("user2", subjects);

    const exported = await shareService.exportFullMap("user1");
    const result = await shareService.forkSubtree("user2", exported, "root");

    // math and chinese should be remapped (conflicts with existing)
    assert.notEqual(result.id_map["math"], "math");
    assert.notEqual(result.id_map["chinese"], "chinese");

    // Original user2 math node should still exist unchanged
    const fullMap = await mapService.readFullMap("user2");
    assert.ok(fullMap.nodes["math"]);
    assert.equal(fullMap.nodes["math"].label, "数学");
  });

  // --- F06：ZIP 是内容交换，不携带个人学习记录（wrongbook / quiz-evaluation） ---

  it("export then import does not carry wrongbook.json (F06)", async () => {
    await mapService.initUser("user1", subjects);
    // Create a wrongbook node under math
    await mapService.addNode("user1", "math", {
      id: "wrongbook-math", label: "错题本", parent: "math", children: [],
      status: "unvisited", relations: [], tags: [], html_files: [],
      node_type: "page:wrongbook", level: "general",
    });
    // Write wrongbook data
    const wrongbookData: WrongBookFile = {
      _version: 1,
      parent_node_id: "math",
      entries: [{
        entry_id: "entry-1",
        concept_category: "代数",
        concept: "一元二次方程",
        wrong_records: [{
          exam_node_id: "exam-quiz",
          question_ref: "Q1",
          user_answer: "x=1",
          correct_answer: "x=2",
          analysis: "计算错误",
          wrong_at: "2025-06-01T10:00:00Z",
          question_text: "解方程 x^2-4=0",
          options: ["A. x=1", "B. x=2", "C. x=3", "D. x=4"],
        }],
        wrong_count: 1,
        first_wrong_at: "2025-06-01T10:00:00Z",
        last_wrong_at: "2025-06-01T10:00:00Z",
        last_reviewed_at: null,
        status: "active",
        source_exam_nodes: ["exam-quiz"],
      }],
    };
    await mapService.writeWrongbook("user1", "wrongbook-math", wrongbookData);

    // Verify the data is there before export
    const before = await mapService.readWrongbook("user1", "wrongbook-math");
    assert.ok(before, "wrongbook should exist before export");
    assert.equal(before.entries.length, 1);

    // Export and import into user2
    const exported = await shareService.exportSubtree("user1", "wrongbook-math");
    await mapService.initUser("user2", [{ id: "placeholder", label: "占位" }]);
    const result = await shareService.forkSubtree("user2", exported, "root");

    const importedId = result.id_map["wrongbook-math"];
    // F06：个人学习记录不随 ZIP 走；目标图从初始状态开始。
    const after = await mapService.readWrongbook("user2", importedId);
    assert.equal(after, null, "wrongbook.json must not be carried by ZIP export/import");
  });

  it("export then import does not carry quiz-evaluation.json (F06)", async () => {
    await mapService.initUser("user1", subjects);
    // Create a quiz node under math
    await mapService.addNode("user1", "math", {
      id: "exam-quiz", label: "测验", parent: "math", children: [],
      status: "unvisited", relations: [], tags: [], html_files: ["exam-quiz.html"],
      node_type: "page:quiz", level: "general",
    });
    await mapService.addHtmlFile("user1", "exam-quiz", "exam-quiz.html", "<h1>测验</h1>");

    // Write quiz evaluation data
    const quizEvalData: QuizEvaluationFile = {
      _version: 1,
      parent_node_id: "math",
      html_file: "exam-quiz.html",
      evaluation: {
        score: 80,
        correct_ratio: "4/5",
        summary: "表现不错",
        question_results: [{
          question_ref: "Q1",
          user_answer: "A",
          is_correct: true,
          correct_answer: "A",
          analysis: "正确",
          concepts: ["代数"],
          partial_score: 1,
          correct_count: 1,
          wrong_count: 0,
        }],
        weak_points: [],
        strong_points: [{ concept: "代数", description: "掌握良好", question_refs: ["Q1"] }],
      },
      submitted_answers: { Q1: "A" },
      taken_at: "2025-06-01T10:00:00Z",
      attempt_count: 1,
    };
    await mapService.writeQuizEvaluation("user1", "exam-quiz", quizEvalData);

    // Verify the data is there before export
    const before = await mapService.readQuizEvaluation("user1", "exam-quiz");
    assert.ok(before, "quiz evaluation should exist before export");
    assert.equal(before.evaluation.score, 80);

    // Export and import into user2
    const exported = await shareService.exportSubtree("user1", "exam-quiz");
    await mapService.initUser("user2", [{ id: "placeholder", label: "占位" }]);
    const result = await shareService.forkSubtree("user2", exported, "root");

    const importedId = result.id_map["exam-quiz"];
    // F06：个人评估不随 ZIP 走；目标图从初始状态开始。
    const after = await mapService.readQuizEvaluation("user2", importedId);
    assert.equal(after, null, "quiz-evaluation.json must not be carried by ZIP export/import");
  });

  it("cloneSubtree preserves wrongbook.json", async () => {
    await mapService.initUser("user1", subjects);
    // Create a wrongbook node under math
    await mapService.addNode("user1", "math", {
      id: "wrongbook-math", label: "错题本", parent: "math", children: [],
      status: "unvisited", relations: [], tags: [], html_files: [],
      node_type: "page:wrongbook", level: "general",
    });
    const wrongbookData: WrongBookFile = {
      _version: 1,
      parent_node_id: "math",
      entries: [{
        entry_id: "entry-1",
        concept_category: "代数",
        concept: "一元二次方程",
        wrong_records: [{
          exam_node_id: "exam-quiz",
          question_ref: "Q1",
          user_answer: "x=1",
          correct_answer: "x=2",
          analysis: "计算错误",
          wrong_at: "2025-06-01T10:00:00Z",
          question_text: "解方程 x^2-4=0",
          options: ["A. x=1", "B. x=2", "C. x=3", "D. x=4"],
        }],
        wrong_count: 1,
        first_wrong_at: "2025-06-01T10:00:00Z",
        last_wrong_at: "2025-06-01T10:00:00Z",
        last_reviewed_at: null,
        status: "active",
        source_exam_nodes: ["exam-quiz"],
      }],
    };
    await mapService.writeWrongbook("user1", "wrongbook-math", wrongbookData);

    // Clone to chinese
    const { idMap } = await mapService.cloneSubtree("user1", "wrongbook-math", "chinese");
    const clonedId = idMap["wrongbook-math"];

    // cloned wrongbook should be non-null because cloneSubtree copies wrongbook.json
    const cloned = await mapService.readWrongbook("user1", clonedId);
    assert.ok(cloned, "cloned wrongbook should not be null — wrongbook.json must be copied during clone");
    assert.equal(cloned.entries.length, 1, "cloned wrongbook should have same entries");
  });

  it("cloneSubtree preserves quiz-evaluation.json", async () => {
    await mapService.initUser("user1", subjects);
    // Create a quiz node under math
    await mapService.addNode("user1", "math", {
      id: "exam-quiz", label: "测验", parent: "math", children: [],
      status: "unvisited", relations: [], tags: [], html_files: ["exam-quiz.html"],
      node_type: "page:quiz", level: "general",
    });
    await mapService.addHtmlFile("user1", "exam-quiz", "exam-quiz.html", "<h1>测验</h1>");

    const quizEvalData: QuizEvaluationFile = {
      _version: 1,
      parent_node_id: "math",
      html_file: "exam-quiz.html",
      evaluation: {
        score: 80,
        correct_ratio: "4/5",
        summary: "表现不错",
        question_results: [{
          question_ref: "Q1",
          user_answer: "A",
          is_correct: true,
          correct_answer: "A",
          analysis: "正确",
          concepts: ["代数"],
          partial_score: 1,
          correct_count: 1,
          wrong_count: 0,
        }],
        weak_points: [],
        strong_points: [{ concept: "代数", description: "掌握良好", question_refs: ["Q1"] }],
      },
      submitted_answers: { Q1: "A" },
      taken_at: "2025-06-01T10:00:00Z",
      attempt_count: 1,
    };
    await mapService.writeQuizEvaluation("user1", "exam-quiz", quizEvalData);

    // Clone to chinese
    const { idMap } = await mapService.cloneSubtree("user1", "exam-quiz", "chinese");
    const clonedId = idMap["exam-quiz"];

    // cloned quiz evaluation should be non-null because cloneSubtree copies quiz-evaluation.json
    const cloned = await mapService.readQuizEvaluation("user1", clonedId);
    assert.ok(cloned, "cloned quiz evaluation should not be null — quiz-evaluation.json must be copied during clone");
    assert.equal(cloned.evaluation.score, 80, "cloned quiz evaluation should preserve score");
  });
});

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

type NodeOverrides = Partial<{
  parent: string | undefined;
  children: string[];
  status: "unvisited" | "mastered" | "need_review";
  relations: string[];
  tags: string[];
  html_files: string[];
  node_type: string;
  level: string;
}>;

function mkNode(id: string, label: string, overrides: NodeOverrides) {
  return {
    id,
    label,
    parent: overrides.parent,
    children: overrides.children ?? [],
    status: overrides.status ?? "unvisited",
    relations: overrides.relations ?? [],
    tags: overrides.tags ?? [],
    html_files: overrides.html_files ?? [],
    node_type: (overrides.node_type as "knowledge") ?? "knowledge",
    level: (overrides.level as "general") ?? "general",
  };
}

interface MakePackageSpec {
  root_id: string;
  format_version?: number;
  root_ids?: string[];
  data_version?: number;
  nodes: Array<{
    node: ReturnType<typeof mkNode>;
    html: Record<string, string>;
    /** Extra JSON data files (e.g. wrongbook.json, quiz-evaluation.json) */
    extraJson?: Record<string, string>;
  }>;
  /** M10：夹带任意条目（模拟旧包/恶意包，如 `skills/evil/SKILL.md`）。 */
  extraEntries?: Record<string, string>;
}

/** Build an in-memory ZIP package from a spec, bypassing the disk-backed export. */
async function makePackage(spec: MakePackageSpec): Promise<Buffer> {
  const archiver = (await import("archiver")).default;
  const { Writable } = await import("node:stream");
  const manifest: ShareZipManifest = {
    format_version: spec.format_version ?? CURRENT_FORMAT_VERSION,
    data_version: spec.data_version ?? CURRENT_DATA_VERSION,
    root_id: spec.root_id,
    root_ids: spec.root_ids,
    exported_at: "2025-01-01T00:00:00Z",
  };
  const archive = archiver("zip", { zlib: { level: 6 } });
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) { chunks.push(chunk); cb(); },
  });
  archive.pipe(sink);
  archive.append(JSON.stringify(manifest, null, 2), { name: "manifest.json" });
  for (const { node, html, extraJson } of spec.nodes) {
    archive.append(JSON.stringify(node, null, 2), { name: `nodes/${node.id}/node.json` });
    for (const [fname, content] of Object.entries(html)) {
      archive.append(content, { name: `nodes/${node.id}/${fname}` });
    }
    if (extraJson) {
      for (const [fname, content] of Object.entries(extraJson)) {
        archive.append(content, { name: `nodes/${node.id}/${fname}` });
      }
    }
  }
  for (const [name, content] of Object.entries(spec.extraEntries ?? {})) {
    archive.append(content, { name });
  }
  await archive.finalize();
  await new Promise<void>((resolve) => {
    if (sink.writableEnded) resolve();
    else sink.on("finish", () => resolve());
  });
  return Buffer.concat(chunks);
}

// --- Data version compatibility tests ---

describe("ShareService: data_version compatibility", () => {
  let mapService: MapService;
  let shareService: ShareService;

  const subjects = [
    { id: "math", label: "数学" },
    { id: "chinese", label: "语文" },
  ];

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    shareService = new ShareService(mapService);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("parsePackage rejects future data_version", async () => {
    const zipBuffer = await makePackage({
      root_id: "physics",
      data_version: 99,
      nodes: [{ node: mkNode("physics", "物理", {}), html: {} }],
    });
    await assert.rejects(
      () => shareService.parsePackage(zipBuffer),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.includes("99"), `error should mention 99: ${err.message}`);
        assert.ok(err.message.includes(`${CURRENT_DATA_VERSION}`), `error should mention current version: ${err.message}`);
        return true;
      },
    );
  });

  it("parsePackage accepts current data_version", async () => {
    const zipBuffer = await makePackage({
      root_id: "physics",
      data_version: CURRENT_DATA_VERSION,
      nodes: [{ node: mkNode("physics", "物理", {}), html: {} }],
    });
    const pkg = await shareService.parsePackage(zipBuffer);
    assert.equal(pkg.manifest.data_version, CURRENT_DATA_VERSION);
    assert.ok(pkg.nodes.get("physics"));
  });

  it("parsePackage migrates V1 node data (status + pages)", async () => {
    // V1 node with status: "learning" and legacy pages field
    const v1Node = {
      id: "math",
      label: "数学",
      status: "learning",
      children: ["math-fraction"],
      relations: [],
      tags: [],
      level: "general",
      node_type: "knowledge",
      html_files: [],
      pages: [{ file: "old.html", title: "Old Page" }],
      _version: 1,
    };
    const childNode = mkNode("math-fraction", "分数", { parent: "math" });

    const zipBuffer = await makePackage({
      root_id: "math",
      data_version: 1,
      nodes: [
        { node: v1Node, html: {} },
        { node: childNode, html: {} },
      ],
    });

    const pkg = await shareService.parsePackage(zipBuffer);

    // V1 "learning" should be migrated to "unvisited"
    const mathNode = pkg.nodes.get("math")!;
    assert.equal(mathNode.node.status, "unvisited", "V1 status 'learning' should be migrated to 'unvisited'");

    // Legacy "pages" field should be removed
    assert.equal("pages" in mathNode.node, false, "V1 'pages' field should be removed after migration");

    // _version should be updated to CURRENT_DATA_VERSION
    assert.equal(mathNode.node._version, CURRENT_DATA_VERSION, "_version should be updated to CURRENT_DATA_VERSION");
  });

  it("parsePackage accepts V3 data_version without error", async () => {
    const zipBuffer = await makePackage({
      root_id: "physics",
      data_version: 3,
      nodes: [{ node: mkNode("physics", "物理", {}), html: {} }],
    });
    const pkg = await shareService.parsePackage(zipBuffer);
    assert.ok(pkg.nodes.get("physics"));
    assert.equal(pkg.nodes.get("physics")!.node._version, CURRENT_DATA_VERSION);
  });

  it("forkSubtree accepts id_prefix with digits after sanitize", async () => {
    await mapService.initUser("user1", subjects);
    const zipBuffer = await makePackage({
      root_id: "physics",
      nodes: [{ node: mkNode("physics", "物理", {}), html: {} }],
    });

    // id_prefix "123" → sanitizeId("123physics") → "n123physics"
    // With the relaxed NODE_ID_RE (digits allowed after first letter), this is now valid.
    const result = await shareService.forkSubtree("user1", zipBuffer, "root", { id_prefix: "123" });
    assert.equal(result.id_map["physics"], "n123physics");
  });
});

// ---------------------------------------------------------------------------
// M10 TC-M10-17：用户 Skill 不进 ZIP（决策 D6 的结构性证明）
// ---------------------------------------------------------------------------

describe("M10 D6: 用户 Skill 与 ZIP 互不往来", () => {
  const USER = "user1";
  const subjects = [{ id: "math", label: "数学" }];
  let mapService: MapService;
  let shareService: ShareService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    shareService = new ShareService(mapService);
  });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("导出包不含 skills/ 条目（哪怕用户 Skill 存在）", async () => {
    await mapService.initUser(USER, subjects);
    await mapService.addNode(USER, "math", {
      id: "algebra", label: "代数", parent: "math", children: [],
      status: "unvisited", relations: [], tags: [], html_files: [],
      node_type: "knowledge", level: "general",
    });
    await mapService.addHtmlFile(USER, "algebra", "algebra.html", "<h1>代数</h1>");
    // 造一个真实存在的用户 Skill
    const skillFile = path.join(TEST_DIR, USER, "skills", "my-skill", "SKILL.md");
    await fse.ensureDir(path.dirname(skillFile));
    await fse.writeFile(skillFile, '---\nname: my-skill\ndescription: "d"\n---\n正文\n', "utf8");

    const zipBuffer = await shareService.exportFullMap(USER);
    const zip = new AdmZip(zipBuffer);
    const entries = zip.getEntries().map((e) => e.entryName.replace(/\\/g, "/"));
    for (const name of entries) {
      assert.ok(!name.startsWith("skills/"), `导出包不得含 skills/ 条目，实际：${name}`);
      assert.ok(!name.endsWith("SKILL.md"), `导出包不得含 SKILL.md，实际：${name}`);
    }
    assert.ok(entries.includes("manifest.json"), "导出包应含 manifest.json");
  });

  it("导入含 skills/evil/SKILL.md 的包 ⇒ 不写入用户根", async () => {
    await mapService.initUser(USER, subjects);
    // 手工造一个"被污染"的包：合法 manifest + nodes/** + 夹带 skills/**（模拟旧包/恶意包）
    const polluted = await makePackage({
      root_id: "physics",
      nodes: [{ node: mkNode("physics", "物理", {}), html: {} }],
      extraEntries: {
        "skills/evil/SKILL.md": '---\nname: evil\ndescription: "d"\n---\n注入\n',
      },
    });

    await shareService.forkSubtree(USER, polluted, "root");
    assert.equal(
      await fse.pathExists(path.join(TEST_DIR, USER, "skills", "evil", "SKILL.md")),
      false,
      "导入不得把包里的 skills/ 写入用户根（只认 manifest.json 与 nodes/**）",
    );
  });
});

describe("评审回归：子树目录名与node.id不一致（R-D1）", () => {
  it("nodes/aaa/node.json 内 id=bbb 时节点与html不分家且id合法", async () => {
    const { removeDirWithRetry } = await import("../_test-utils.js");
    const R_DIR = path.join(process.cwd(), "data-test-share-service-rd1");
    await removeDirWithRetry(R_DIR);
    const rMap = new MapService(R_DIR);
    const rShare = new ShareService(rMap);
    await rMap.initUser("user1", [{ id: "math", label: "数学" }]);
    const _mapService = rMap;
    const _shareService = rShare;
    void _mapService;
    void _shareService;
    const archiver = (await import("archiver")).default;
    const { Writable } = await import("node:stream");
    const manifest = {
      format_version: CURRENT_FORMAT_VERSION,
      data_version: CURRENT_DATA_VERSION,
      root_id: "aaa",
      exported_at: "2025-01-01T00:00:00Z",
    };
    const archive = archiver("zip", { zlib: { level: 6 } });
    const chunks: Buffer[] = [];
    const sink = new Writable({ write(chunk: Buffer, _enc, cb) { chunks.push(chunk); cb(); } });
    archive.pipe(sink);
    archive.append(JSON.stringify(manifest, null, 2), { name: "manifest.json" });
    archive.append(JSON.stringify(mkNode("bbb", "B", { parent: undefined }), null, 2), { name: "nodes/aaa/node.json" });
    await archive.finalize();
    await new Promise<void>((resolve) => {
      if (sink.writableEnded) resolve();
      else sink.on("finish", () => resolve());
    });
    const zip = Buffer.concat(chunks);
    const result = await rShare.forkSubtree("user1", zip, "root");
    const newId = (result.id_map as Record<string, string>)["aaa"];
    assert.ok(newId, "id_map 应以目录名 aaa 为键");
    const stored = await rMap.readNode("user1", newId);
    await removeDirWithRetry(R_DIR);
    assert.equal(stored.id, newId);
  });
});

describe("评审回归：安全加固（M11–M14）", () => {
  const m11subjects = [{ id: "math", label: "数学" }];

  it("M11 路径穿越条目 → 整包 400 中文拒绝，不写盘", async () => {
    await removeDirWithRetry(TEST_DIR);
    const lMap = new MapService(TEST_DIR);
    const lShare = new ShareService(lMap);
    await lMap.initUser("user1", m11subjects);
    const polluted = await makePackage({
      root_id: "physics",
      nodes: [{ node: mkNode("physics", "物理", {}), html: {} }],
      extraEntries: {
        "nodes/../../evil/node.json": JSON.stringify(mkNode("evil", "E", {})),
      },
    });

    await assert.rejects(() => lShare.forkSubtree("user1", polluted, "root"), /非法路径/);
    assert.equal(
      await fse.pathExists(path.join(TEST_DIR, "evil", "node.json")),
      false,
    );
    await removeDirWithRetry(TEST_DIR);
  });

  it("M12 单文件超 20MB → 中文拒绝（zip bomb 首道闸）", async () => {
    await removeDirWithRetry(TEST_DIR);
    const lMap = new MapService(TEST_DIR);
    const lShare = new ShareService(lMap);
    await lMap.initUser("user1", m11subjects);
    const big = await makePackage({
      root_id: "physics",
      nodes: [{ node: mkNode("physics", "物理", {}), html: { "big.html": "a".repeat(21 * 1024 * 1024) } }],
    });

    await assert.rejects(() => lShare.forkSubtree("user1", big, "root"), /过大/);
    await removeDirWithRetry(TEST_DIR);
  });

  it("M13 两万节点 parent 链拓扑排序不爆栈且父前子后", () => {
    const N = 20000;
    const nodes = new Map<string, { node: { id: string; parent?: string }; htmlFiles: Map<string, string>; extraJsonFiles: Map<string, string> }>();
    for (let i = 0; i < N; i++) {
      nodes.set(`n${i}`, {
        node: { id: `n${i}`, parent: i === 0 ? undefined : `n${i - 1}` },
        htmlFiles: new Map(),
        extraJsonFiles: new Map(),
      });
    }
    const sorted = topologicalSort({ manifest: {}, nodes } as never);
    assert.equal(sorted.length, N);
    assert.equal(sorted[0], "n0");
    assert.equal(sorted[N - 1], `n${N - 1}`);
  });

  it("M13b parent 成环照常终止且两节点都在", () => {
    const mk = (id: string, parent?: string) => ({
      node: { id, parent }, htmlFiles: new Map(), extraJsonFiles: new Map(),
    });
    const nodes = new Map<string, ReturnType<typeof mk>>();
    nodes.set("a", mk("a", "b"));
    nodes.set("b", mk("b", "a"));
    const sorted = topologicalSort({ manifest: {}, nodes } as never);
    assert.deepEqual([...sorted].sort(), ["a", "b"]);
  });

  it("M14 parent 指向包外 → 节点照常落盘不崩（孤儿留痕，见 warn 日志）", async () => {
    await removeDirWithRetry(TEST_DIR);
    const lMap = new MapService(TEST_DIR);
    const lShare = new ShareService(lMap);
    await lMap.initUser("user1", m11subjects);
    const zip = await makePackage({
      root_id: "orphan",
      nodes: [{ node: mkNode("orphan", "孤儿", { parent: "ghost" }), html: {} }],
    });

    const result = await lShare.forkSubtree("user1", zip, "root");
    assert.ok(result.id_map["orphan"]);
    const stored = await lMap.readNode("user1", result.id_map["orphan"]!);
    assert.equal(stored.id, result.id_map["orphan"]);
    await removeDirWithRetry(TEST_DIR);
  });
});
