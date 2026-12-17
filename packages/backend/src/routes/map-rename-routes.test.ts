/**
 * Routes: PUT /nodes/:nodeId (label) + POST /nodes/:nodeId/rename-id
 *
 * Guards the validation / conflict / not-found paths of the two new endpoints for inline
 * node editing. The happy-path logic (label rename, id relink) is covered at the service
 * layer in map-service-rename.test.ts (which runs without git). Route-layer success paths
 * would trigger the module-level gitStateService.autoCommitIfAvailable against the real
 * config.dataDir — avoided here to keep the test hermetic.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import { mapRoutes } from "./map.js";
import { MapService } from "../services/map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-map-rename-routes");

describe("Map rename routes — validation / conflict / not-found paths", () => {
  let app: FastifyInstance;
  let mapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    app = Fastify({ logger: false });
    (app as unknown as { mapService: MapService }).mapService = mapService;
    app.register(cors, { origin: true });
    await app.register(mapRoutes);
    await app.ready();
    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);
    await mapService.addNode("user1", "math", { id: "math-child", label: "子", parent: "math" });
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("PUT label returns 409 on stale expected_revision", async () => {
    const stale = mapService.getRevision("user1");
    mapService.bumpRevision("user1");
    const res = await app.inject({
      method: "PUT",
      url: "/api/map/user1/nodes/math-child",
      payload: { label: "x", expected_revision: stale },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, "revision_conflict");
  });

  it("PUT without label/status is a no-op returning ok", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/map/user1/nodes/math-child",
      payload: {},
    });
    assert.equal(res.statusCode, 200, res.body);
  });

  it("POST rename-id returns 400 on missing new_id", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/map/user1/nodes/math-child/rename-id",
      payload: { new_label: "x" },
    });
    assert.equal(res.statusCode, 400);
  });

  it("POST rename-id returns 400 on illegal new_id (digits)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/map/user1/nodes/math-child/rename-id",
      payload: { new_id: "math-2" },
    });
    assert.equal(res.statusCode, 400);
  });

  it("POST rename-id returns 409 on stale expected_revision", async () => {
    const stale = mapService.getRevision("user1");
    mapService.bumpRevision("user1");
    const res = await app.inject({
      method: "POST",
      url: "/api/map/user1/nodes/math-child/rename-id",
      payload: { new_id: "math-proper", expected_revision: stale },
    });
    assert.equal(res.statusCode, 409);
  });
});
