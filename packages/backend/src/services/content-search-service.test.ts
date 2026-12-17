import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { ContentSearchService, clearSearchIndexCache } from "./content-search-service.js";
import { MapService } from "./map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-content-search");
const DATA_DIR = path.join(TEST_DIR, "data");
const USER_ID = "default";

/** 写一个最小合法节点：node.json + 一个 html 文件。 */
async function writeNode(
  nodeId: string,
  label: string,
  html: string,
  parent?: string,
): Promise<void> {
  const nodeDir = path.join(DATA_DIR, USER_ID, "nodes", nodeId);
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

async function writeNoteNode(
  nodeId: string,
  label: string,
  markdown: string,
  noteUid: string,
  parent = "root",
): Promise<void> {
  const nodeDir = path.join(DATA_DIR, USER_ID, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.writeFile(path.join(nodeDir, "note.md"), markdown, "utf-8");
  const node = {
    id: nodeId,
    label,
    parent,
    status: "unvisited" as const,
    children: [] as string[],
    relations: [] as string[],
    level: "general" as const,
    tags: [] as string[],
    node_type: "page:note" as const,
    note_uid: noteUid,
    html_files: [],
  };
  await fse.writeJSON(path.join(nodeDir, "node.json"), node);
}

async function writeMap(children: { id: string; label: string; ref: string }[]): Promise<void> {
  await fse.ensureDir(path.join(DATA_DIR, USER_ID));
  await fse.writeJSON(path.join(DATA_DIR, USER_ID, "map.json"), {
    id: "root",
    label: "root",
    children,
    relations: [],
  });
}

describe("ContentSearchService", () => {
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

  it("搜'分数' 只命中分数节点，snippet 含'分数'", async () => {
    await writeNode("math-fraction", "分数", "<html><head><title>分数</title></head><body><p>分数运算入门</p></body></html>", "root");
    await writeNode("poetry", "古诗", "<html><head><title>古诗</title></head><body><p>唐诗鉴赏</p></body></html>", "root");
    await writeMap([
      { id: "math-fraction", label: "分数", ref: "nodes/math-fraction/node.json" },
      { id: "poetry", label: "古诗", ref: "nodes/poetry/node.json" },
    ]);

    const results = await searchService.search(USER_ID, "分数", "all");
    assert.equal(results.length, 1);
    assert.equal(results[0].nodeId, "math-fraction");
    assert.equal(results[0].snippet.includes("分数"), true);
  });

  it("搜'古诗' 只命中古诗节点", async () => {
    await writeNode("math-fraction", "分数", "<html><body><p>分数运算</p></body></html>", "root");
    await writeNode("poetry", "古诗", "<html><body><p>古诗鉴赏</p></body></html>", "root");
    await writeMap([
      { id: "math-fraction", label: "分数", ref: "nodes/math-fraction/node.json" },
      { id: "poetry", label: "古诗", ref: "nodes/poetry/node.json" },
    ]);

    const results = await searchService.search(USER_ID, "古诗", "all");
    assert.equal(results.length, 1);
    assert.equal(results[0].nodeId, "poetry");
  });

  it("mode=all 仅命中同时含两词的节点", async () => {
    await writeNode("a", "甲", "<html><body><p>这里有分数 也有运算</p></body></html>", "root");
    await writeNode("b", "乙", "<html><body><p>这里只有分数</p></body></html>", "root");
    await writeMap([
      { id: "a", label: "甲", ref: "nodes/a/node.json" },
      { id: "b", label: "乙", ref: "nodes/b/node.json" },
    ]);

    const results = await searchService.search(USER_ID, "分数 运算", "all");
    assert.equal(results.length, 1);
    assert.equal(results[0].nodeId, "a");
  });

  it("mode=any 两节点都命中", async () => {
    await writeNode("a", "甲", "<html><body><p>分数运算</p></body></html>", "root");
    await writeNode("b", "乙", "<html><body><p>古诗鉴赏</p></body></html>", "root");
    await writeMap([
      { id: "a", label: "甲", ref: "nodes/a/node.json" },
      { id: "b", label: "乙", ref: "nodes/b/node.json" },
    ]);

    const results = await searchService.search(USER_ID, "分数 古诗", "any");
    assert.equal(results.length, 2);
    const ids = results.map((r) => r.nodeId).sort();
    assert.deepEqual(ids, ["a", "b"]);
  });

  it("mode=exact 仅命中连续出现整句的节点", async () => {
    await writeNode("a", "甲", "<html><body><p>这一页讲的是分数运算</p></body></html>", "root");
    await writeNode("b", "乙", "<html><body><p>分数 的 运算 分开了</p></body></html>", "root");
    await writeMap([
      { id: "a", label: "甲", ref: "nodes/a/node.json" },
      { id: "b", label: "乙", ref: "nodes/b/node.json" },
    ]);

    const results = await searchService.search(USER_ID, "分数运算", "exact");
    assert.equal(results.length, 1);
    assert.equal(results[0].nodeId, "a");
  });

  it("无命中返回空数组不报错", async () => {
    await writeNode("a", "甲", "<html><body><p>分数</p></body></html>", "root");
    await writeMap([{ id: "a", label: "甲", ref: "nodes/a/node.json" }]);

    const results = await searchService.search(USER_ID, "不存在的词", "all");
    assert.deepEqual(results, []);
  });

  it("空 query 返回空数组", async () => {
    await writeNode("a", "甲", "<html><body><p>分数</p></body></html>", "root");
    await writeMap([{ id: "a", label: "甲", ref: "nodes/a/node.json" }]);

    const results = await searchService.search(USER_ID, "   ", "all");
    assert.deepEqual(results, []);
  });

  it("snippet 命中词被 {{hit}}...{{/hit}} 包裹", async () => {
    await writeNode("a", "甲", "<html><body><p>这里有一段关于分数的正文内容</p></body></html>", "root");
    await writeMap([{ id: "a", label: "甲", ref: "nodes/a/node.json" }]);

    const results = await searchService.search(USER_ID, "分数", "all");
    assert.equal(results.length, 1);
    assert.equal(results[0].snippet.includes("{{hit}}分数{{/hit}}"), true, `snippet 应包裹命中词，实际: ${results[0].snippet}`);
  });

  it("BUG: 中文长段落命中（minisearch 默认中文不分词会漏）", async () => {
    // 复现：minisearch 默认按非字母数字切词，中文整段当一个 token，
    // 在长段落里搜"分数"会命中不了。修复后用 2-gram processTerm 切词，
    // 长段落里的"分数"子串也能命中。
    await writeNode(
      "a",
      "长段落",
      "<html><body><p>我有一道关于分数的题目需要解答，它涉及到通分和约分的方法。</p></body></html>",
      "root",
    );
    await writeMap([{ id: "a", label: "长段落", ref: "nodes/a/node.json" }]);

    const results = await searchService.search(USER_ID, "分数", "all");
    assert.equal(results.length, 1, "中文长段落里搜'分数'应命中");
    assert.equal(results[0].nodeId, "a");
  });

  it("排序：标题命中节点 score 高于仅正文命中节点", async () => {
    // 一个节点标题就是"分数"，另一个节点只是正文提到"分数"
    await writeNode("title-hit", "分数", "<html><head><title>分数</title></head><body><p>其他内容</p></body></html>", "root");
    await writeNode("body-hit", "其他", "<html><head><title>其他</title></head><body><p>这里有分数的讲解</p></body></html>", "root");
    await writeMap([
      { id: "title-hit", label: "分数", ref: "nodes/title-hit/node.json" },
      { id: "body-hit", label: "其他", ref: "nodes/body-hit/node.json" },
    ]);

    const results = await searchService.search(USER_ID, "分数", "all");
    assert.ok(results.length >= 2, "应至少命中两个节点");
    const titleHit = results.find((r) => r.nodeId === "title-hit");
    const bodyHit = results.find((r) => r.nodeId === "body-hit");
    assert.ok(titleHit && bodyHit, "两个节点都应命中");
    assert.ok(
      (titleHit.score ?? 0) > (bodyHit.score ?? 0),
      `标题命中 score 应更高: title=${titleHit.score} body=${bodyHit.score}`,
    );
  });

  it("indexes note.md visible text and reports the note markdown target", async () => {
    const noteUid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
    await writeNoteNode(
      "area-notes",
      "面积课笔记",
      "## 公式\n\n原文甲：底乘高\n\n只属于笔记的检索词：梯形面积\n",
      noteUid,
    );
    await writeMap([
      { id: "area-notes", label: "面积课笔记", ref: "nodes/area-notes/node.json" },
    ]);

    const results = await searchService.search(USER_ID, "梯形面积", "all");
    assert.equal(results.length, 1);
    assert.equal(results[0].nodeId, "area-notes");
    assert.equal(results[0].htmlFile, "note.md");
    assert.equal(results[0].title, "面积课笔记");
    assert.equal(results[0].snippet.includes("梯形面积"), true);
  });

  it("rebuilds the cache when note.md changes", async () => {
    const noteUid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
    await writeNoteNode("area-notes", "面积课笔记", "旧笔记内容\n", noteUid);
    await writeMap([
      { id: "area-notes", label: "面积课笔记", ref: "nodes/area-notes/node.json" },
    ]);

    assert.equal((await searchService.search(USER_ID, "旧笔记内容", "all")).length, 1);
    await fse.writeFile(
      path.join(DATA_DIR, USER_ID, "nodes", "area-notes", "note.md"),
      "新笔记内容\n",
      "utf-8",
    );
    assert.equal((await searchService.search(USER_ID, "旧笔记内容", "all")).length, 0);
    assert.equal((await searchService.search(USER_ID, "新笔记内容", "all")).length, 1);
  });
});
