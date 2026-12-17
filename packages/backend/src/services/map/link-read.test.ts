import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../../_test-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import { MapService } from "../map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "map-link-read-test");

/** 标准树：math-density（真，有页有进度）+ physics-solid-pressure（真）+ 前置 link */
async function initLinkTree(service: MapService): Promise<void> {
  await service.initUser("u1", [
    { id: "math", label: "数学" },
    { id: "physics", label: "物理" },
  ]);
  await service.addNode("u1", "math", {
    id: "math-density",
    label: "密度",
    parent: "math",
    status: "mastered" as const,
    children: [],
    relations: [],
    level: "general" as const,
    tags: [],
  });
  await service.addHtmlFile("u1", "math-density", "math-density.html", "<h1>密度</h1>");
  const density = await service.readNode("u1", "math-density");
  density.mastery = "会算密度";
  density.last_topic = "密度公式";
  await service.writeNode("u1", density);

  await service.addNode("u1", "physics", {
    id: "physics-solid-pressure",
    label: "固体压强",
    parent: "physics",
    status: "unvisited" as const,
    children: [],
    relations: [],
    level: "general" as const,
    tags: [],
  });

  // 前置软链接（P1 新 API；RED 阶段不存在）
  await (service as unknown as Record<string, Function>).addLinkNode("u1", "physics-solid-pressure", {
    id: "solid-pressure-density-link",
    label: "前置：密度",
    link_target: "math-density",
  });
}

describe("link-read: readFullMap 代理", () => {
  let service: MapService;
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("link 代理 target 的页面与进度，label 保留别名", async () => {
    await initLinkTree(service);
    const full = await service.readFullMap("u1");
    const link = full.nodes["solid-pressure-density-link"];
    assert.ok(link, "link 应在树上");
    assert.equal(link.is_link, true);
    assert.equal(link.link_target, "math-density");
    assert.equal(link.has_html, true, "代理 target 的 has_html");
    assert.equal(link.html_file, "math-density.html", "代理 target 的主页面");
    assert.ok(link.html_files.includes("math-density.html"));
    assert.equal(link.status, "mastered", "进度归真节点");
    assert.equal(link.mastery, "会算密度");
    assert.equal(link.label, "前置：密度", "label 保留别名");
    assert.equal(link.target_label, "密度");
  });

  it("真节点 is_link 为 false，无 target_label", async () => {
    await initLinkTree(service);
    const full = await service.readFullMap("u1");
    assert.equal(full.nodes["math-density"].is_link, false);
    assert.equal(full.nodes["math-density"].target_label, undefined);
  });

  it("link 目录本身无 html 落盘（引用非拷贝）", async () => {
    await initLinkTree(service);
    const full = await service.readFullMap("u1");
    assert.deepEqual(full.nodes["solid-pressure-density-link"].html_files, ["math-density.html"]);
    const fse = (await import("fs-extra")).default;
    const linkDir = path.join(TEST_DIR, "u1", "nodes", "solid-pressure-density-link");
    const names = await fse.readdir(linkDir);
    assert.ok(!names.some((n: string) => n.endsWith(".html")), "link 目录不得有 html 文件");
  });

  it("findReferrers 列出指向真节点的所有 link", async () => {
    await initLinkTree(service);
    const refs = await (service as unknown as Record<string, Function>).findReferrers("u1", "math-density");
    assert.equal(refs.length, 1);
    assert.equal(refs[0].linkId, "solid-pressure-density-link");
    assert.equal(refs[0].parentId, "physics-solid-pressure");
    const none = await (service as unknown as Record<string, Function>).findReferrers(
      "u1",
      "physics-solid-pressure",
    );
    assert.deepEqual(none, []);
  });
});
