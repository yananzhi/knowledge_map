import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { mapRoutes } from "./map.js";
import { MapService } from "../services/map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-map-stats-api");

describe("Map Stats API", () => {
  let app: Fastify.FastifyInstance;
  let mapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);

    app = Fastify();
    app.register(cors, { origin: true });
    const testMapService = new MapService(TEST_DIR);
    app.decorate("mapService", testMapService);
    await app.register(mapRoutes);
    await app.ready();

    mapService = new MapService(TEST_DIR);
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("GET /api/map/:userId/stats returns stats for initialized user", async () => {
    await mapService.initUser("testuser", [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);

    const res = await app.inject({
      method: "GET",
      url: "/api/map/testuser/stats",
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    // initUser creates 2 subject nodes, both unvisited, no HTML files
    assert.equal(body.nodeCount, 2);
    assert.equal(body.pageCount, 0);
    assert.equal(body.nodesByStatus.unvisited, 2);
    assert.equal(body.nodesByStatus.mastered, undefined);
    assert.equal(body.nodesByStatus.need_review, undefined);
  });

  it("GET /api/map/:userId/stats counts pages (nodes with HTML files)", async () => {
    await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);

    // Add a child node with an HTML file
    await mapService.addNode("testuser", "math", {
      id: "math-intro",
      label: "数学入门",
      parent: "math",
      status: "mastered",
      children: [],
      relations: [],
      level: "general",
      tags: [],
      html_files: ["math-intro.html"],
    });
    // Write an actual HTML file so has_html is true
    const nodeDir = path.join(TEST_DIR, "testuser", "nodes", "math-intro");
    await fse.ensureDir(nodeDir);
    await fse.writeFile(path.join(nodeDir, "math-intro.html"), "<h1>Intro</h1>");

    // Add another child without HTML
    await mapService.addNode("testuser", "math", {
      id: "math-advanced",
      label: "高等数学",
      parent: "math",
      status: "need_review",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/map/testuser/stats",
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    // 3 nodes: math (unvisited), math-intro (mastered), math-advanced (need_review)
    assert.equal(body.nodeCount, 3);
    // Only math-intro has HTML
    assert.equal(body.pageCount, 1);
    assert.equal(body.nodesByStatus.unvisited, 1);
    assert.equal(body.nodesByStatus.mastered, 1);
    assert.equal(body.nodesByStatus.need_review, 1);
  });

  it("GET /api/map/:userId/stats returns 400 for invalid userId", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/map/bad%20user/stats",
    });

    assert.equal(res.statusCode, 400);
    const body = res.json();
    assert.equal(body.error, "Invalid userId");
  });

  it("GET /api/map/:userId/stats initializes default map for new user and returns stats", async () => {
    // readFullMap auto-initializes a new user with DEFAULT_SUBJECTS,
    // so getStats (which calls readFullMap) should also work for a new user
    const res = await app.inject({
      method: "GET",
      url: "/api/map/newuser/stats",
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    // DEFAULT_SUBJECTS has 6 entries
    assert.equal(body.nodeCount, 6);
    assert.equal(body.pageCount, 0);
    assert.equal(body.nodesByStatus.unvisited, 6);
  });

  it("POST /api/map/:userId/nodes sets parent from parentId when body omits it", async () => {
    // Regression: a manually-inserted child (Insert key / inline edit) sends only
    // { id, label } without an explicit parent. The route must derive parent from
    // parentId so renameNodeId / moveNode relink logic classifies the node correctly
    // (parent===undefined ⇒ treated as root-level, which skips parent.children update).
    await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
    const res = await app.inject({
      method: "POST",
      url: "/api/map/testuser/nodes",
      payload: { parentId: "math", node: { id: "child", label: "子" } },
    });
    assert.equal(res.statusCode, 200, res.body);
    const node = await mapService.readNode("testuser", "child");
    assert.equal(node.parent, "math");
  });

  it("POST /api/map/:userId/nodes with parentId=root leaves parent undefined", async () => {
    await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
    const res = await app.inject({
      method: "POST",
      url: "/api/map/testuser/nodes",
      payload: { parentId: "root", node: { id: "newroot", label: "新根" } },
    });
    assert.equal(res.statusCode, 200, res.body);
    const node = await mapService.readNode("testuser", "newroot");
    assert.equal(node.parent, undefined);
  });
});
