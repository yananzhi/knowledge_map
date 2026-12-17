import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import {
  ContentSearchService,
  clearSearchIndexCache,
  getSearchIndexCacheStats,
} from "./content-search-service.js";
import { MapService } from "./map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-content-search-cache");
const DATA_DIR = path.join(TEST_DIR, "data");
const USER_ID = "default";

/** 写一个最小合法节点：node.json + 一个 html 文件。 */
async function writeNode(
  nodeId: string,
  label: string,
  html: string,
  userId = USER_ID,
  parent?: string,
): Promise<void> {
  const nodeDir = path.join(DATA_DIR, userId, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.writeFile(path.join(nodeDir, `${nodeId}.html`), html, "utf-8");
  const node = {
    id: nodeId,
    label,
    parent,
    status: "unvisited" as const,
    children: [] as string[],
    relations: [] as string[],
    level: "general" as const,
    tags: [] as string[],
    node_type: "knowledge" as const,
    html_files: [`${nodeId}.html`],
  };
  await fse.writeJSON(path.join(nodeDir, "node.json"), node);
}

async function writeMap(
  children: { id: string; label: string; ref: string }[],
  userId = USER_ID,
): Promise<void> {
  await fse.ensureDir(path.join(DATA_DIR, userId));
  await fse.writeJSON(path.join(DATA_DIR, userId, "map.json"), {
    id: "root",
    label: "root",
    children,
    relations: [],
  });
}

describe("ContentSearchService 索引缓存", () => {
  let mapService: MapService;
  let searchService: ContentSearchService;

  beforeEach(async () => {
    clearSearchIndexCache();
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(DATA_DIR);
    mapService = new MapService(DATA_DIR);
    searchService = new ContentSearchService(mapService, DATA_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("无变更时第二次搜索命中缓存（只重建一次）", async () => {
    await writeNode("a", "甲", "<html><body><p>分数运算入门</p></body></html>", USER_ID, "root");
    await writeMap([{ id: "a", label: "甲", ref: "nodes/a/node.json" }]);

    const first = await searchService.search(USER_ID, "分数", "all");
    assert.equal(first.length, 1);
    const afterFirst = getSearchIndexCacheStats();
    assert.equal(afterFirst.rebuilds, 1);
    assert.equal(afterFirst.entries, 1);

    const second = await searchService.search(USER_ID, "分数", "all");
    assert.deepEqual(second, first);
    const afterSecond = getSearchIndexCacheStats();
    assert.equal(afterSecond.rebuilds, 1, "无变更时不应重建索引");
    assert.equal(afterSecond.hits, 1);
  });

  it("addHtmlFile 更新正文后缓存失效并返回新内容", async () => {
    await writeNode("a", "甲", "<html><body><p>分数运算入门</p></body></html>", USER_ID, "root");
    await writeMap([{ id: "a", label: "甲", ref: "nodes/a/node.json" }]);

    const before = await searchService.search(USER_ID, "分数", "all");
    assert.equal(before.length, 1);

    await mapService.addHtmlFile(USER_ID, "a", "a.html", "<html><body><p>古诗鉴赏赏析</p></body></html>");

    const afterOld = await searchService.search(USER_ID, "分数", "all");
    assert.deepEqual(afterOld, [], "旧内容应已不在索引中");
    const afterNew = await searchService.search(USER_ID, "古诗", "all");
    assert.equal(afterNew.length, 1);
    assert.equal(afterNew[0].nodeId, "a");
    assert.equal(getSearchIndexCacheStats().rebuilds, 2);
  });

  it("删除 HTML 文件后缓存失效", async () => {
    await writeNode("a", "甲", "<html><body><p>分数运算入门</p></body></html>", USER_ID, "root");
    await writeMap([{ id: "a", label: "甲", ref: "nodes/a/node.json" }]);

    const before = await searchService.search(USER_ID, "分数", "all");
    assert.equal(before.length, 1);

    await fse.remove(path.join(DATA_DIR, USER_ID, "nodes", "a", "a.html"));

    const after = await searchService.search(USER_ID, "分数", "all");
    assert.deepEqual(after, [], "文件删除后不应再命中");
  });

  it("改 label 后 breadcrumb 刷新（node.json 纳入指纹）", async () => {
    await writeNode("a", "甲", "<html><body><p>分数运算入门</p></body></html>", USER_ID, "root");
    await writeMap([{ id: "a", label: "甲", ref: "nodes/a/node.json" }]);

    const before = await searchService.search(USER_ID, "分数", "all");
    assert.equal(before[0].breadcrumb, "甲");

    await mapService.renameNodeLabel(USER_ID, "a", "乙");

    const after = await searchService.search(USER_ID, "分数", "all");
    assert.equal(after.length, 1);
    assert.equal(after[0].breadcrumb, "乙");
  });

  it("缓存命中时不读盘（恢复 mtime 后返回旧内容）", async () => {
    // "分数运算入门" 与 "古诗鉴赏赏析" 同为 6 个 CJK 字符 → 同字节长度，
    // 恢复 mtime 后指纹一致，命中缓存则返回旧内容，证明没有读盘。
    await writeNode("a", "甲", "<html><body><p>分数运算入门</p></body></html>", USER_ID, "root");
    await writeMap([{ id: "a", label: "甲", ref: "nodes/a/node.json" }]);

    const before = await searchService.search(USER_ID, "分数", "all");
    assert.equal(before.length, 1);
    assert.ok(before[0].snippet.includes("分数"));

    const htmlPath = path.join(DATA_DIR, USER_ID, "nodes", "a", "a.html");
    const stat = await fse.stat(htmlPath);
    await fse.writeFile(htmlPath, "<html><body><p>古诗鉴赏赏析</p></body></html>", "utf-8");
    // 指纹 mtime 取整到毫秒，utimes 毫秒级恢复即精确命中（亚毫秒位是浮点噪声，实现侧已取整）。
    await fse.utimes(htmlPath, stat.atimeMs / 1000, stat.mtimeMs / 1000);

    const staleNew = await searchService.search(USER_ID, "古诗", "all");
    assert.deepEqual(staleNew, [], "指纹未变应命中缓存，不应看到新内容");
    const staleOld = await searchService.search(USER_ID, "分数", "all");
    assert.equal(staleOld.length, 1, "指纹未变应命中缓存，旧内容仍在");
    assert.ok(getSearchIndexCacheStats().hits >= 2);
  });

  it("多用户缓存隔离", async () => {
    await writeNode("a", "甲", "<html><body><p>分数运算</p></body></html>", "userA", "root");
    await writeMap([{ id: "a", label: "甲", ref: "nodes/a/node.json" }], "userA");
    await writeNode("b", "乙", "<html><body><p>古诗鉴赏</p></body></html>", "userB", "root");
    await writeMap([{ id: "b", label: "乙", ref: "nodes/b/node.json" }], "userB");

    const ra = await searchService.search("userA", "分数", "all");
    assert.equal(ra.length, 1);
    assert.equal(ra[0].nodeId, "a");

    const rb = await searchService.search("userB", "分数", "all");
    assert.deepEqual(rb, [], "userB 没有分数内容，不应串到 userA 的索引");

    const rb2 = await searchService.search("userB", "古诗", "all");
    assert.equal(rb2.length, 1);
    assert.equal(getSearchIndexCacheStats().entries, 2);
  });
});
