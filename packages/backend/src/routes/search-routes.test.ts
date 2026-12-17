import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import { removeDirWithRetry } from "../_test-utils.js";
import { searchRoutes } from "./search-routes.js";
import { MapService } from "../services/map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-search-routes");
const DATA_DIR = path.join(TEST_DIR, "data");
const USER_ID = "default";

// searchRoutes 用 config.dataDir（延迟读取，与 pages.ts 一致），
// monkey-patch 使测试隔离生效。
const { config } = await import("../config.js");
const origDataDir = config.dataDir;

async function writeNode(nodeId: string, label: string, html: string): Promise<void> {
  const nodeDir = path.join(DATA_DIR, USER_ID, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.writeFile(path.join(nodeDir, `${nodeId}.html`), html, "utf-8");
  await fse.writeJSON(path.join(nodeDir, "node.json"), {
    id: nodeId,
    label,
    parent: "root",
    status: "unvisited",
    children: [],
    relations: [],
    level: "general",
    tags: [],
    node_type: "knowledge",
    html_files: [`${nodeId}.html`],
  });
}

describe("Search content API", () => {
  let app: Fastify.FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(DATA_DIR);
    config.dataDir = DATA_DIR;
    await fse.ensureDir(path.join(DATA_DIR, USER_ID));
    await fse.writeJSON(path.join(DATA_DIR, USER_ID, "map.json"), {
      id: "root",
      label: "root",
      children: [],
      relations: [],
    });

    app = Fastify({ logger: false });
    app.decorate("mapService", new MapService(DATA_DIR));
    await app.register(searchRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
    config.dataDir = origDataDir;
  });

  it("GET /api/search/:userId/content?q=分数&mode=all → 200 + JSON 数组", async () => {
    await writeNode("math-fraction", "分数", "<html><head><title>分数</title></head><body><p>分数运算入门</p></body></html>");
    // map.json 要有 children 才能被 readFullMap 遍历到
    await fse.writeJSON(path.join(DATA_DIR, USER_ID, "map.json"), {
      id: "root", label: "root",
      children: [{ id: "math-fraction", label: "分数", ref: "nodes/math-fraction/node.json" }],
      relations: [],
    });

    const res = await app.inject({
      method: "GET",
      url: `/api/search/${USER_ID}/content?q=${encodeURIComponent("分数")}&mode=all`,
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.ok(Array.isArray(body));
    assert.equal(body.length, 1);
    assert.equal(body[0].nodeId, "math-fraction");
    assert.equal(body[0].snippet.includes("{{hit}}"), true);
  });

  it("缺 q → 400", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/search/${USER_ID}/content?mode=all`,
    });
    assert.equal(res.statusCode, 400);
  });

  it("非法 mode → 400", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/search/${USER_ID}/content?q=${encodeURIComponent("分数")}&mode=regex`,
    });
    assert.equal(res.statusCode, 400);
  });

  it("非法 userId → 400", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/search/../etc/content?q=x&mode=all`,
    });
    assert.ok(res.statusCode === 400 || res.statusCode === 404, `path traversal 应被挡，实际 ${res.statusCode}`);
  });

  it("无命中 → 200 + []", async () => {
    await writeNode("math-fraction", "分数", "<html><body><p>分数</p></body></html>");
    await fse.writeJSON(path.join(DATA_DIR, USER_ID, "map.json"), {
      id: "root", label: "root",
      children: [{ id: "math-fraction", label: "分数", ref: "nodes/math-fraction/node.json" }],
      relations: [],
    });

    const res = await app.inject({
      method: "GET",
      url: `/api/search/${USER_ID}/content?q=${encodeURIComponent("不存在词")}&mode=all`,
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), []);
  });

  it("多 html_files 节点 → 每个文件独立条目", async () => {
    const nodeDir = path.join(DATA_DIR, USER_ID, "nodes", "multi");
    await fse.ensureDir(nodeDir);
    await fse.writeFile(path.join(nodeDir, "multi.html"), "<html><body><p>分数第一页</p></body></html>", "utf-8");
    await fse.writeFile(path.join(nodeDir, "multi-extra.html"), "<html><body><p>分数第二页</p></body></html>", "utf-8");
    await fse.writeJSON(path.join(nodeDir, "node.json"), {
      id: "multi", label: "多页", parent: "root",
      status: "unvisited", children: [], relations: [], level: "general", tags: [], node_type: "knowledge",
      html_files: ["multi.html", "multi-extra.html"],
    });
    await fse.writeJSON(path.join(DATA_DIR, USER_ID, "map.json"), {
      id: "root", label: "root",
      children: [{ id: "multi", label: "多页", ref: "nodes/multi/node.json" }],
      relations: [],
    });

    const res = await app.inject({
      method: "GET",
      url: `/api/search/${USER_ID}/content?q=${encodeURIComponent("分数")}&mode=all`,
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.length, 2, "两个 html 文件应各返回一条");
    const files = body.map((r: { htmlFile: string }) => r.htmlFile).sort();
    assert.deepEqual(files, ["multi-extra.html", "multi.html"]);
  });
});
