import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import AdmZip from "adm-zip";
import { MapService } from "./map-service.js";
import { ShareService } from "./share-service.js";
import { CURRENT_DATA_VERSION, CURRENT_FORMAT_VERSION } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-share-link");
const NOW = "2026-10-30T00:00:00.000Z";

/** user1: math-density（真，有页）+ physics-solid-pressure（真）+ link（压强→密度） */
async function initLinkWorld(svc: MapService, userId: string): Promise<void> {
  await svc.initUser(userId, [
    { id: "math", label: "数学" },
    { id: "physics", label: "物理" },
  ]);
  await svc.addNode(userId, "math", {
    id: "math-density", label: "密度", parent: "math",
    status: "unvisited", children: [], relations: [], tags: [], level: "general",
    node_type: "knowledge", html_files: [],
  });
  await svc.addHtmlFile(
    userId,
    "math-density",
    "math-density.html",
    '<h1>密度</h1><a href="/api/pages/user1/math-density/math-density.html">自链</a>',
  );
  await svc.addNode(userId, "physics", {
    id: "physics-solid-pressure", label: "固体压强", parent: "physics",
    status: "unvisited", children: [], relations: [], tags: [], level: "general",
    node_type: "knowledge", html_files: [],
  });
  const svcAny = svc as unknown as Record<string, Function>;
  await svcAny.addLinkNode(userId, "physics-solid-pressure", {
    id: "pressure-density-link", label: "前置：密度", link_target: "math-density",
  });
}

function manifestOf(zip: Buffer): Record<string, unknown> {
  const entry = new AdmZip(zip).getEntry("manifest.json");
  assert.ok(entry, "包内应有 manifest.json");
  return JSON.parse(entry.getData().toString("utf-8")) as Record<string, unknown>;
}

describe("share link 导出三模式", () => {
  let svc: MapService;
  let share: ShareService;
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    svc = new MapService(TEST_DIR);
    share = new ShareService(svc);
    await initLinkWorld(svc, "user1");
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("keep（默认）：link 原样进包，link_target 保留，无 html", async () => {
    const zip = await share.exportSubtree("user1", "physics-solid-pressure");
    const manifest = manifestOf(zip);
    assert.equal(manifest.link_mode ?? "keep", "keep");
    const pkg = await share.parsePackage(zip);
    const link = pkg.nodes.get("pressure-density-link");
    assert.ok(link, "包内应有 link");
    assert.equal(link.node.link_target, "math-density");
    assert.equal(link.htmlFiles.size, 0, "link 自身无 html 进包");
  });

  it("materialize：link 就地变真节点（浅拷目标单节点页，内链改写）", async () => {
    const zip = await share.exportSubtree("user1", "physics-solid-pressure", { linkMode: "materialize" } as never);
    const manifest = manifestOf(zip);
    assert.equal(manifest.link_mode, "materialize");
    assert.deepEqual(manifest.materialized_ids, ["pressure-density-link"]);
    const pkg = await share.parsePackage(zip);
    const node = pkg.nodes.get("pressure-density-link");
    assert.ok(node, "包内应有展开后的节点");
    assert.equal(node.node.link_target, null, "已是独立真节点");
    assert.equal(node.node.label, "前置：密度", "别名保留");
    const html = node.htmlFiles.get("math-density.html");
    assert.ok(html, "目标单节点页应拷入（文件名沿用）");
    assert.ok(
      (html as string).includes("/api/pages/user1/pressure-density-link/"),
      "页内指向目标的 URL 应改写到新 id",
    );
    assert.ok(!(html as string).includes("/api/pages/user1/math-density/"), "旧目标引用应被改掉");
  });

  it("skeleton：link 退化为空节点（无 link_target、无 html、无溯源）", async () => {
    const zip = await share.exportSubtree("user1", "physics-solid-pressure", { linkMode: "skeleton" } as never);
    const manifest = manifestOf(zip);
    assert.equal(manifest.link_mode, "skeleton");
    assert.deepEqual(manifest.skeleton_ids, ["pressure-density-link"]);
    const pkg = await share.parsePackage(zip);
    const node = pkg.nodes.get("pressure-density-link");
    assert.ok(node);
    assert.equal(node.node.link_target, null);
    assert.equal(node.htmlFiles.size, 0);
    const raw = JSON.parse(
      new AdmZip(zip).getEntry("nodes/pressure-density-link/node.json")!.getData().toString("utf-8"),
    ) as Record<string, unknown>;
    assert.ok(!("ex-link" in raw) && !JSON.stringify(raw).includes("ex-link"), "不留溯源标记");
  });

  it("previewImport：keep 包报 link_count", async () => {
    const zip = await share.exportSubtree("user1", "physics-solid-pressure");
    const preview = await share.previewImport("user1", zip);
    assert.equal(preview.link_count, 1);
  });
});

describe("share link 导入 A–D", () => {
  let svc: MapService;
  let share: ShareService;
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    svc = new MapService(TEST_DIR);
    share = new ShareService(svc);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("A：link+target 同包 → 双双改名且指向不断", async () => {
    await initLinkWorld(svc, "exporter");
    const zip = await share.exportFullMap("exporter");
    await svc.initUser("importer", [
      { id: "math", label: "数学" },
      { id: "physics", label: "物理" },
    ]);
    // 全量导出进了 importer：math/physics 学科冲突 → -n2；density 无冲突 → 保持原 id
    const result = await share.forkSubtree("importer", zip, "root");
    const newDensity = result.id_map["math-density"];
    assert.equal(newDensity, "math-density");
    assert.notEqual(result.id_map["math"], "math", "学科冲突应改名");
    const newLink = result.id_map["pressure-density-link"];
    const linkNode = await svc.readNode("importer", newLink);
    assert.equal(linkNode.link_target, newDensity, "内部 link 跟 idMap 重映射");
    assert.equal(result.link_count, 1);
    assert.equal(result.orphan_link_count ?? 0, 0);
  });

  it("B：仅 link 进包 + 目标空间有同 id → 落盘即用", async () => {
    await initLinkWorld(svc, "exporter");
    // 只导压强子树（含 link，不含 density）
    const zip = await share.exportSubtree("exporter", "physics-solid-pressure");
    await svc.initUser("importer", [
      { id: "math", label: "数学" },
      { id: "physics", label: "物理" },
    ]);
    await svc.addNode("importer", "math", {
      id: "math-density", label: "密度", parent: "math",
      status: "unvisited", children: [], relations: [], tags: [], level: "general",
      node_type: "knowledge", html_files: [],
    });
    await svc.addHtmlFile("importer", "math-density", "math-density.html", "<h1>密度</h1>");
    const result = await share.forkSubtree("importer", zip, "physics");
    assert.equal(result.orphan_link_count ?? 0, 0);
    const full = await svc.readFullMap("importer");
    const linkId = result.id_map["pressure-density-link"];
    assert.equal(full.nodes[linkId].has_html, true, "link 即用，代理到已存在目标");
  });

  it("C：仅 link 进包 + 目标空间无该 id → 置灰 orphan；补齐目标后自动恢复", async () => {
    await initLinkWorld(svc, "exporter");
    const zip = await share.exportSubtree("exporter", "physics-solid-pressure");
    await svc.initUser("importer", [
      { id: "math", label: "数学" },
      { id: "physics", label: "物理" },
    ]);
    const result = await share.forkSubtree("importer", zip, "physics");
    assert.equal(result.orphan_link_count, 1);
    const orphanPath = path.join(TEST_DIR, "importer", "nodes", "_orphan.json");
    const orphan = await fse.readJson(orphanPath);
    assert.ok(
      (orphan.entries as Array<{ id: string }>).some((e) => e.id === result.id_map["pressure-density-link"]),
      "缺 target 的 link 应记 orphan",
    );
    const linkId = result.id_map["pressure-density-link"];
    let full = await svc.readFullMap("importer");
    assert.equal(full.nodes[linkId].has_html, false, "置灰：打不开");
    // 补齐同 id 目标 → 自动恢复（代理可用 + orphan 记录清零）
    await svc.addNode("importer", "math", {
      id: "math-density", label: "密度", parent: "math",
      status: "unvisited", children: [], relations: [], tags: [], level: "general",
      node_type: "knowledge", html_files: [],
    });
    await svc.addHtmlFile("importer", "math-density", "math-density.html", "<h1>密度</h1>");
    full = await svc.readFullMap("importer");
    assert.equal(full.nodes[linkId].has_html, true, "补齐目标后自动恢复");
    const orphanAfter = await fse.readJson(orphanPath);
    assert.ok(
      !(orphanAfter.entries as Array<{ id: string }>).some((e) => e.id === linkId),
      "目标补齐后 orphan 记录应清零（addNode 触发）",
    );
    // detectOrphans 全量对账：无悬空 link ⇒ 不再记入
    const found = await svc.detectOrphans("importer");
    assert.ok(!found.some((e) => e.id === linkId));
  });

  it("D：只导真节点 → 包外旧 link 不受影响", async () => {
    await initLinkWorld(svc, "exporter");
    // userB：旧 density + 指过去的 link
    await svc.initUser("userB", [
      { id: "math", label: "数学" },
      { id: "physics", label: "物理" },
    ]);
    await svc.addNode("userB", "math", {
      id: "math-density", label: "旧密度", parent: "math",
      status: "unvisited", children: [], relations: [], tags: [], level: "general",
      node_type: "knowledge", html_files: [],
    });
    const svcAny = svc as unknown as Record<string, Function>;
    await svcAny.addLinkNode("userB", "physics", {
      id: "old-link", label: "旧引用", link_target: "math-density",
    });
    // 只导 exporter 的 density（无 link）
    const zip = await share.exportSubtree("exporter", "math-density");
    const result = await share.forkSubtree("userB", zip, "math");
    assert.ok(result.id_map["math-density"] !== "math-density", "冲突应改名");
    const oldLink = await svc.readNode("userB", "old-link");
    assert.equal(oldLink.link_target, "math-density", "旧 link 仍指旧真节点，不跟新副本");
  });

  it("forkSubtree 挂载到 link 之下 → 拒绝", async () => {    await initLinkWorld(svc, "exporter");
    const zip = await share.exportSubtree("exporter", "math-density");
    await svc.initUser("importer", [
      { id: "math", label: "数学" },
      { id: "physics", label: "物理" },
    ]);
    const svcAny = svc as unknown as Record<string, Function>;
    await svc.addNode("importer", "math", {
      id: "math-density", label: "密度", parent: "math",
      status: "unvisited", children: [], relations: [], tags: [], level: "general",
      node_type: "knowledge", html_files: [],
    });
    await svcAny.addLinkNode("importer", "physics", {
      id: "host-link", label: "宿主", link_target: "math-density",
    });
    let msg = "";
    try {
      await share.forkSubtree("importer", zip, "host-link");
    } catch (err) {
      msg = err instanceof Error ? err.message : String(err);
    }
    assert.ok(msg.includes("叶子"), `挂载到 link 下应被拒，实际: ${msg}`);
  });

  it("导入时 link 自带 children（脏包/脏盘）→ 落盘清零（link 永远叶子）", async () => {
    await initLinkWorld(svc, "exporter");
    // 手工写脏 link（服务层 Guard 平时不让建）
    const dirty = await svc.readNode("exporter", "pressure-density-link");
    dirty.children = ["math-density"];
    await svc.writeNode("exporter", dirty);
    const zip = await share.exportSubtree("exporter", "physics-solid-pressure");
    await svc.initUser("importer", [
      { id: "math", label: "数学" },
      { id: "physics", label: "物理" },
    ]);
    const result = await share.forkSubtree("importer", zip, "physics");
    const linkId = result.id_map["pressure-density-link"];
    const imported = await svc.readNode("importer", linkId);
    assert.deepEqual(imported.children, []);
  });

  it("计划包混入 link → 跳过并计 dead_links（不炸）", async () => {
    await svc.initUser("planuser", [{ id: "math", label: "数学" }]);
    const planShare = new ShareService(svc, { nowFn: () => NOW });
    const plan = {
      _version: 1,
      id: "plan-src",
      goal: "学前置",
      goal_concept: "前置",
      status: "active",
      created_at: NOW,
      updated_at: NOW,
      overview: { purpose: "t", status: "pending" },
      prerequisites: [{ id: "pre-1", concept: "密度", node_id: "link-x", ref: null, probe_type: "chat", status: "pending" }],
      concepts: [],
      applications: [],
      extensions: [],
    };
    const { default: archiver } = await import("archiver");
    const { Writable } = await import("node:stream");
    const archive = archiver("zip", { zlib: { level: 6 } });
    const chunks: Buffer[] = [];
    const sink = new Writable({ write(c: Buffer, _e, cb: () => void) { chunks.push(c); cb(); } });
    archive.pipe(sink);
    archive.append(JSON.stringify({
      format_version: 1,
      data_version: CURRENT_DATA_VERSION,
      root_id: "plan:plan-src",
      kind: "plan-with-pages",
      plan_id: "plan-src",
      page_ids: ["link-x"],
      exported_at: NOW,
    }), { name: "manifest.json" });
    archive.append(JSON.stringify(plan), { name: "plan.json" });
    archive.append(JSON.stringify({
      id: "link-x", label: "前置", status: "unvisited", children: [], relations: [], tags: [],
      level: "general", node_type: "knowledge", html_files: [], link_target: "math-density",
    }), { name: "nodes/link-x/node.json" });
    await archive.finalize();
    await new Promise<void>((resolve) => {
      if (sink.writableEnded) resolve();
      else sink.on("finish", () => resolve());
    });
    const result = await planShare.importPlanPackage("planuser", Buffer.concat(chunks), "root");
    assert.ok((result.dead_links ?? 0) >= 1, "混入的 link 应计 dead_links 并跳过");
  });
});
