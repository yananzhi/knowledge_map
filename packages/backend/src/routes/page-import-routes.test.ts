/**
 * POST /api/map/:userId/nodes/:nodeId/import-html 路由测试。
 *
 * 特性：把用户本地的单文件 HTML（如儿童做的 canvas 游戏）导入到没有页面的节点。
 * 服务端校验：userId/nodeId 格式、节点存在、非 wrongbook、html_files 为空（仅限空节点）、
 * content 非空 ≤20MB 且含 HTML 标记；文件统一落盘为 {nodeId}.html 并更新 node.json。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import { pageImportRoutes } from "./page-import-routes.js";
import { MapService } from "../services/map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-page-import");
const GAME_HTML = "<!DOCTYPE html><html lang=\"zh-CN\"><head><title>偷金子</title></head><body><canvas id=\"cv\"></canvas><script>'use strict';</script></body></html>";

describe("POST /api/map/:userId/nodes/:nodeId/import-html", () => {
  let app: FastifyInstance;
  let mapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);

    app = Fastify();
    app.register(cors, { origin: true });
    mapService = new MapService(TEST_DIR);
    app.decorate("mapService", mapService);
    await app.register(pageImportRoutes);
    await app.ready();

    await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  /** 建一个无页面节点，可选预置 html_files */
  async function setupNode(nodeId: string, opts: { htmlFile?: string; nodeType?: string } = {}): Promise<void> {
    await mapService.addNode("testuser", "root", {
      id: nodeId,
      label: nodeId,
      ...(opts.nodeType ? { node_type: opts.nodeType } : {}),
      ...(opts.htmlFile ? { html_files: [opts.htmlFile] } : {}),
    });
  }

  it("happy path：写入 {nodeId}.html 并更新 node.json html_files", async () => {
    await setupNode("game-one");
    const res = await app.inject({
      method: "POST",
      url: "/api/map/testuser/nodes/game-one/import-html",
      payload: { content: GAME_HTML },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.html_file, "game-one.html");

    const written = await fse.readFile(
      path.join(TEST_DIR, "testuser", "nodes", "game-one", "game-one.html"),
      "utf-8",
    );
    assert.equal(written, GAME_HTML);
    const node = await mapService.readNode("testuser", "game-one");
    assert.ok(node.html_files.includes("game-one.html"));
  });

  it("节点已有页面 → 409 拒绝（仅限空节点）", async () => {
    await setupNode("game-two", { htmlFile: "existing.html" });
    const res = await app.inject({
      method: "POST",
      url: "/api/map/testuser/nodes/game-two/import-html",
      payload: { content: GAME_HTML },
    });
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error, /already has/);
  });

  it("节点不存在 → 404", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/map/testuser/nodes/missing-node/import-html",
      payload: { content: GAME_HTML },
    });
    assert.equal(res.statusCode, 404);
  });

  it("wrongbook 节点 → 400 拒绝", async () => {
    await setupNode("wrong-page", { nodeType: "page:wrongbook" });
    const res = await app.inject({
      method: "POST",
      url: "/api/map/testuser/nodes/wrong-page/import-html",
      payload: { content: GAME_HTML },
    });
    assert.equal(res.statusCode, 400);
  });

  it("Markdown note nodes cannot be overwritten through HTML import", async () => {
    await mapService.addNoteNode("testuser", "root", {
      id: "area-notes",
      label: "Area notes",
      node_type: "page:note",
      note_uid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/map/testuser/nodes/area-notes/import-html",
      payload: { content: GAME_HTML },
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /Markdown note/);
    assert.equal(
      await fse.pathExists(path.join(TEST_DIR, "testuser", "nodes", "area-notes", "area-notes.html")),
      false,
    );
  });

  it("content 缺失或空白 → 400", async () => {
    await setupNode("game-three");
    const missing = await app.inject({
      method: "POST",
      url: "/api/map/testuser/nodes/game-three/import-html",
      payload: {},
    });
    assert.equal(missing.statusCode, 400);
    const empty = await app.inject({
      method: "POST",
      url: "/api/map/testuser/nodes/game-three/import-html",
      payload: { content: "   " },
    });
    assert.equal(empty.statusCode, 400);
  });

  it("超过 20MB → 400", async () => {
    await setupNode("game-four");
    const big = "<html><body>" + "a".repeat(21 * 1024 * 1024) + "</body></html>";
    const res = await app.inject({
      method: "POST",
      url: "/api/map/testuser/nodes/game-four/import-html",
      payload: { content: big },
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /20MB|too large/i);
  });

  it("不含 HTML 标记的纯文本 → 400 invalid html", async () => {
    await setupNode("game-five");
    const res = await app.inject({
      method: "POST",
      url: "/api/map/testuser/nodes/game-five/import-html",
      payload: { content: "hello world, not an html" },
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /html/i);
  });

  it("非法 userId / nodeId 格式 → 400", async () => {
    const badUser = await app.inject({
      method: "POST",
      url: "/api/map/bad!user/nodes/game-one/import-html",
      payload: { content: GAME_HTML },
    });
    assert.equal(badUser.statusCode, 400);
    const badNode = await app.inject({
      method: "POST",
      url: "/api/map/testuser/nodes/Bad_Node/import-html",
      payload: { content: GAME_HTML },
    });
    assert.equal(badNode.statusCode, 400);
  });

  it("BUG: 导入后创建 git 快照（版本管理）", async () => {
    await setupNode("game-git");
    const { simpleGit } = await import("simple-git");
    const git = simpleGit(path.join(TEST_DIR, "testuser"));
    const res = await app.inject({
      method: "POST",
      url: "/api/map/testuser/nodes/game-git/import-html",
      payload: { content: GAME_HTML },
    });
    assert.equal(res.statusCode, 200);
    // 版本管理依赖 git 历史，导入后应有包含 import-html 的提交
    const logAfter = await git.log();
    const hasImportCommit = logAfter.all.some((c) => c.message.includes("import-html"));
    assert.equal(hasImportCommit, true, "导入后应创建 git 快照，供版本管理显示");
  });

  it("BUG: 导入后 GET /api/map 立即可见 has_html（软件内刷新无需整页重载）", async () => {
    await setupNode("game-refresh");
    const res = await app.inject({
      method: "POST",
      url: "/api/map/testuser/nodes/game-refresh/import-html",
      payload: { content: GAME_HTML },
    });
    assert.equal(res.statusCode, 200);
    // 用 service 直读验证落盘立即可见（等价于软件内刷新走的 readFullMap）
    const fullMap = await mapService.readFullMap("testuser");
    const node = fullMap.nodes["game-refresh"] as unknown as Record<string, unknown>;
    assert.equal(node.has_html, true, "刷新后节点应显示有页面");
    assert.ok((node.html_files as unknown as string[]).includes("game-refresh.html"));
  });
});
