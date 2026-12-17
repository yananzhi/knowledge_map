import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { mapRoutes } from "../routes/map.js";
import { MapService } from "../services/map-service.js";
import { ShareService } from "../services/share-service.js";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-map-sync");

const ROOT_CHILDREN = [{ id: "math", label: "数学" }];

function newNode(id: string, label: string, parent = "math") {
  return {
    id,
    label,
    parent,
    status: "unvisited" as const,
    children: [] as string[],
    relations: [] as string[],
    level: "general" as const,
    tags: [] as string[],
    node_type: "knowledge" as const,
    html_files: [] as string[],
    _version: CURRENT_DATA_VERSION,
  };
}

describe("Map content revision (sync)", () => {
  let app: Fastify.FastifyInstance;
  let mapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    app = Fastify();
    app.register(cors, { origin: true });
    mapService = new MapService(TEST_DIR);
    app.decorate("mapService", mapService);
    await app.register(mapRoutes);
    await app.ready();
    await mapService.initUser("u1", ROOT_CHILDREN);
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("getRevision defaults to 0, bumpRevision increments and is per-user isolated", () => {
    assert.equal(mapService.getRevision("u1"), 0);
    assert.equal(mapService.getRevision("u2"), 0);
    assert.equal(mapService.bumpRevision("u1"), 1);
    assert.equal(mapService.bumpRevision("u1"), 2);
    assert.equal(mapService.getRevision("u1"), 2);
    // u2 unaffected
    assert.equal(mapService.getRevision("u2"), 0);
  });

  it("GET /api/map/:userId/revision returns current revision", async () => {
    mapService.bumpRevision("u1");
    mapService.bumpRevision("u1");
    const res = await app.inject({ method: "GET", url: "/api/map/u1/revision" });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { revision: 2 });
  });

  it("read-only endpoints (readFullMap, stats) do not bump revision", async () => {
    const before = mapService.getRevision("u1");
    await app.inject({ method: "GET", url: "/api/map/u1" });
    await app.inject({ method: "GET", url: "/api/map/u1/stats" });
    await app.inject({ method: "GET", url: "/api/map/u1/revision" });
    assert.equal(mapService.getRevision("u1"), before);
  });

  it("POST /nodes (addNode) bumps revision on success", async () => {
    const before = mapService.getRevision("u1");
    const res = await app.inject({
      method: "POST",
      url: "/api/map/u1/nodes",
      payload: { parentId: "math", node: { id: "math-frac", label: "分数" } },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(mapService.getRevision("u1"), before + 1);
  });

  it("PUT /nodes/:nodeId (updateNodeStatus) bumps revision on success", async () => {
    await mapService.addNode("u1", "math", newNode("math-frac", "分数"));
    const before = mapService.getRevision("u1");
    const res = await app.inject({
      method: "PUT",
      url: "/api/map/u1/nodes/math-frac",
      payload: { status: "mastered" },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(mapService.getRevision("u1"), before + 1);
  });

  it("POST /nodes/:nodeId/move bumps revision on success", async () => {
    await mapService.addNode("u1", "math", newNode("math-frac", "分数"));
    await mapService.addNode("u1", "math", newNode("math-geo", "几何"));
    const before = mapService.getRevision("u1");
    const res = await app.inject({
      method: "POST",
      url: "/api/map/u1/nodes/math-frac/move",
      payload: { new_parent_id: "math-geo" },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(mapService.getRevision("u1"), before + 1);
  });

  it("POST /nodes/:nodeId/clone bumps revision on success", async () => {
    await mapService.addNode("u1", "math", newNode("math-frac", "分数"));
    const before = mapService.getRevision("u1");
    const res = await app.inject({
      method: "POST",
      url: "/api/map/u1/nodes/math-frac/clone",
      payload: { target_parent_id: "math" },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(mapService.getRevision("u1"), before + 1);
  });

  it("POST /nodes/batch-delete bumps revision on success", async () => {
    await mapService.addNode("u1", "math", newNode("math-frac", "分数"));
    const before = mapService.getRevision("u1");
    const res = await app.inject({
      method: "POST",
      url: "/api/map/u1/nodes/batch-delete",
      payload: { node_ids: ["math-frac"] },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(mapService.getRevision("u1"), before + 1);
  });

  it("failed write (addNode with bad parent) does NOT bump revision", async () => {
    const before = mapService.getRevision("u1");
    const res = await app.inject({
      method: "POST",
      url: "/api/map/u1/nodes",
      payload: { parentId: "nonexistent", node: { id: "x", label: "x" } },
    });
    assert.equal(res.statusCode, 500);
    assert.equal(mapService.getRevision("u1"), before);
  });
});

describe("Share import bumps revision", () => {
  let mapService: MapService;
  let shareService: ShareService;
  let testDir: string;

  beforeEach(async () => {
    testDir = path.join(process.cwd(), `data-test-map-sync-share-${process.pid}`);
    await fse.remove(testDir);
    await fse.ensureDir(testDir);
    mapService = new MapService(testDir);
    shareService = new ShareService(mapService);
    await mapService.initUser("u1", ROOT_CHILDREN);
    await mapService.addNode("u1", "math", newNode("math-frac", "分数"));
  });

  afterEach(async () => {
    await fse.remove(testDir);
  });

  it("forkSubtree bumps revision after a successful import", async () => {
    const zip = await shareService.exportSubtree("u1", "math-frac");
    const before = mapService.getRevision("u1");
    await shareService.forkSubtree("u1", zip, "math");
    assert.equal(mapService.getRevision("u1"), before + 1);
  });
});
