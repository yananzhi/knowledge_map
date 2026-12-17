import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import { makeContentSearchTools } from "./search-tools.js";
import { loadSkillToolGroups } from "../skills/tool-slots.js";
import { clearSearchIndexCache } from "../../services/content-search-service.js";
import { MapService } from "../../services/map-service.js";
import type { ToolContext } from "./context.js";

const TEST_DIR = path.join(process.cwd(), "data-test-search-tools");
const DATA_DIR = path.join(TEST_DIR, "data");
const USER_ID = "default";

async function writeNode(nodeId: string, label: string, html: string): Promise<void> {
  const nodeDir = path.join(DATA_DIR, USER_ID, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.writeFile(path.join(nodeDir, `${nodeId}.html`), html, "utf-8");
  await fse.writeJSON(path.join(nodeDir, "node.json"), {
    id: nodeId,
    label,
    status: "unvisited" as const,
    children: [] as string[],
    relations: [] as string[],
    level: "general" as const,
    tags: [] as string[],
    node_type: "knowledge" as const,
    html_files: [`${nodeId}.html`],
  });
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

describe("search_content 工具", () => {
  let ctx: ToolContext;

  beforeEach(async () => {
    clearSearchIndexCache();
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(DATA_DIR);
    const mapService = new MapService(DATA_DIR);
    ctx = { userId: USER_ID, dataDir: DATA_DIR, mapService };
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("命中：返回 node_id/标题/面包屑/片段/score，display 点名", async () => {
    await writeNode("math-fraction", "分数", "<html><head><title>分数</title></head><body><p>分数运算入门</p></body></html>");
    await writeMap([{ id: "math-fraction", label: "分数", ref: "nodes/math-fraction/node.json" }]);

    const tools = makeContentSearchTools(ctx);
    const result = await tools.search_content.execute({ query: "分数" });
    assert.equal(result.success, true);
    assert.equal(result.result, "success");
    const data = result.data as { matches: Array<Record<string, unknown>>; total: number };
    assert.equal(data.total, 1);
    assert.equal(data.matches[0].node_id, "math-fraction");
    assert.equal(data.matches[0].html_file, "math-fraction.html");
    assert.equal(data.matches[0].title, "分数");
    assert.equal(data.matches[0].breadcrumb, "分数");
    assert.ok(String(data.matches[0].snippet).includes("分数"));
    assert.equal(typeof data.matches[0].score, "number");
    assert.ok((result.display ?? "").includes("分数"));
    assert.equal(typeof result.duration_ms, "number");
    assert.deepEqual(result.updated_nodes, undefined);
  });

  it("无命中：成功 + 空数组 + display 指引换词/search_nodes", async () => {
    await writeNode("a", "甲", "<html><body><p>分数</p></body></html>");
    await writeMap([{ id: "a", label: "甲", ref: "nodes/a/node.json" }]);

    const tools = makeContentSearchTools(ctx);
    const result = await tools.search_content.execute({ query: "不存在的词" });
    assert.equal(result.success, true);
    assert.deepEqual((result.data as { matches: unknown[] }).matches, []);
    assert.ok((result.display ?? "").includes("search_nodes"));
  });

  it("空 query／缺 query：参数校验失败", async () => {
    const tools = makeContentSearchTools(ctx);
    const empty = await tools.search_content.execute({ query: "   " });
    assert.equal(empty.success, false);
    const missing = await tools.search_content.execute({});
    assert.equal(missing.success, false);
  });

  it("超过 8 条时截断到 8 条", async () => {
    const children: { id: string; label: string; ref: string }[] = [];
    for (let i = 0; i < 10; i++) {
      const id = `n-${i}`;
      await writeNode(id, `节点${i}`, `<html><body><p>这里讲分数的内容${i}</p></body></html>`);
      children.push({ id, label: `节点${i}`, ref: `nodes/${id}/node.json` });
    }
    await writeMap(children);

    const tools = makeContentSearchTools(ctx);
    const result = await tools.search_content.execute({ query: "分数" });
    assert.equal(result.success, true);
    assert.equal((result.data as { total: number }).total, 8);
  });

  it("元数据：readOnly + silent，不标 mapDirty", async () => {
    const tools = makeContentSearchTools(ctx);
    assert.equal(tools.search_content.readOnly, true);
    assert.equal(tools.search_content.silent, true);
    assert.equal(tools.search_content.mapDirty, undefined);
  });

  it("content-search 槽位装配出且仅出 search_content", async () => {
    const assembled = loadSkillToolGroups(["content-search"], { toolCtx: ctx });
    assert.deepEqual(Object.keys(assembled), ["search_content"]);
  });
});
