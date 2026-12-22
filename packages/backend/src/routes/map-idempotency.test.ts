import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { removeDirWithRetry } from "../_test-utils.js";
import { mapRoutes } from "./map.js";
import { MapService } from "../services/map-service.js";
import { resetAllMapRuntimeStatesForTests } from "../services/concurrency/runtime-state.js";

const TEST_DIR = path.join(process.cwd(), "data-test-map-idempotency-api");
const prevMode = process.env.KW_CONCURRENCY_MODE;

describe("POST /api/map/:userId/nodes idempotency", () => {
  let app: Fastify.FastifyInstance;
  let mapService: MapService;

  beforeEach(async () => {
    process.env.KW_CONCURRENCY_MODE = "domain";
    resetAllMapRuntimeStatesForTests();
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    app = Fastify();
    app.register(cors, { origin: true });
    mapService = new MapService(TEST_DIR);
    app.decorate("mapService", mapService);
    await app.register(mapRoutes);
    await app.ready();
    await mapService.initUser("u1", [{ id: "math", label: "数学" }]);
  });

  afterEach(async () => {
    await app.close();
    if (prevMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
    else process.env.KW_CONCURRENCY_MODE = prevMode;
    resetAllMapRuntimeStatesForTests();
    await removeDirWithRetry(TEST_DIR);
  });

  const payload = (label = "节点一", extra: Record<string, unknown> = {}) => ({
    parentId: "math",
    node: { id: "n1", label },
    expected_revision: 0,
    ...extra,
  });

  it("replays the same key and params once, persists the receipt, and rejects key reuse with different params", async () => {
    const first = await app.inject({
      method: "POST",
      url: "/api/map/u1/nodes",
      payload: payload("节点一", { idempotency_key: "create-key-1" }),
    });
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(first.json(), { ok: true });
    assert.equal(mapService.getRevision("u1"), 1);
    const node = await mapService.readNode("u1", "n1");
    assert.equal(node.label, "节点一");

    const receiptDir = path.join(TEST_DIR, ".kw-concurrency", "receipts", "rest-add-node");
    const receipts = await fse.readdir(receiptDir);
    assert.equal(receipts.length, 1);

    // Same key + same params (even with the now-stale expected_revision) replays.
    const replay = await app.inject({
      method: "POST",
      url: "/api/map/u1/nodes",
      payload: payload("节点一", { idempotency_key: "create-key-1" }),
    });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json(), { ok: true });
    assert.equal(mapService.getRevision("u1"), 1);
    assert.equal((await mapService.readNode("u1", "n1")).label, "节点一");
    assert.equal((await fse.readdir(receiptDir)).length, 1);

    // Same key + different params is a conflict and writes nothing.
    const reused = await app.inject({
      method: "POST",
      url: "/api/map/u1/nodes",
      payload: payload("节点二", { idempotency_key: "create-key-1" }),
    });
    assert.equal(reused.statusCode, 409, reused.body);
    assert.equal(reused.json().code, "IDEMPOTENCY_KEY_REUSED");
    assert.equal((await mapService.readNode("u1", "n1")).label, "节点一");
    assert.equal(mapService.getRevision("u1"), 1);
  });

  it("serializes concurrent requests with the same key into one node and one revision bump", async () => {
    const [a, b] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/api/map/u1/nodes",
        payload: payload("并发节点", { idempotency_key: "concurrent-key" }),
      }),
      app.inject({
        method: "POST",
        url: "/api/map/u1/nodes",
        payload: payload("并发节点", { idempotency_key: "concurrent-key" }),
      }),
    ]);
    assert.equal(a.statusCode, 200, a.body);
    assert.equal(b.statusCode, 200, b.body);
    assert.equal(mapService.getRevision("u1"), 1);
    assert.equal((await mapService.readNode("u1", "n1")).label, "并发节点");
    const receipts = await fse.readdir(
      path.join(TEST_DIR, ".kw-concurrency", "receipts", "rest-add-node"),
    );
    assert.equal(receipts.length, 1);
  });

  it("replays link creation with the same key once and conflicts on different params", async () => {
    await mapService.addNode("u1", "math", { id: "target", label: "目标节点" });
    const linkPayload = (label = "链接节点") => ({
      target_id: "target",
      label,
      link_id: "lnk-one",
      expected_revision: 0,
      idempotency_key: "link-key-1",
    });
    const first = await app.inject({
      method: "POST",
      url: "/api/map/u1/nodes/math/link",
      payload: linkPayload(),
    });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().link_id, "lnk-one");
    assert.equal(mapService.getRevision("u1"), 1);
    const math = await mapService.readNode("u1", "math");
    assert.deepEqual(math.children, ["target", "lnk-one"]);

    const replay = await app.inject({
      method: "POST",
      url: "/api/map/u1/nodes/math/link",
      payload: linkPayload(),
    });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().link_id, "lnk-one");
    assert.equal(mapService.getRevision("u1"), 1);
    assert.deepEqual((await mapService.readNode("u1", "math")).children, ["target", "lnk-one"]);

    const reused = await app.inject({
      method: "POST",
      url: "/api/map/u1/nodes/math/link",
      payload: linkPayload("另一个标签"),
    });
    assert.equal(reused.statusCode, 409, reused.body);
    assert.equal(reused.json().code, "IDEMPOTENCY_KEY_REUSED");
    assert.equal(mapService.getRevision("u1"), 1);
  });

  it("replays clone creation once with the same key and stores the snapshot hash receipt", async () => {
    await mapService.addNode("u1", "math", { id: "clone-src", label: "Clone Source" });
    const clonePayload = (target = "root") => ({
      target_parent_id: target,
      expected_revision: 0,
      idempotency_key: "clone-key-1",
    });
    const first = await app.inject({
      method: "POST",
      url: "/api/map/u1/nodes/clone-src/clone",
      payload: clonePayload(),
    });
    assert.equal(first.statusCode, 200, first.body);
    const firstBody = first.json();
    assert.equal(firstBody.idMap["clone-src"], "clone-src-n2");
    assert.equal(firstBody.clonedCount, 1);
    assert.equal(mapService.getRevision("u1"), 1);
    const mapAfter = await mapService.readMap("u1");
    assert.equal(mapAfter.children.filter((c) => c.id === "clone-src-n2").length, 1);

    const replay = await app.inject({
      method: "POST",
      url: "/api/map/u1/nodes/clone-src/clone",
      payload: clonePayload(),
    });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json(), firstBody);
    assert.equal(mapService.getRevision("u1"), 1);
    assert.equal(
      (await mapService.readMap("u1")).children.filter((c) => c.id === "clone-src-n2").length,
      1,
    );

    const reused = await app.inject({
      method: "POST",
      url: "/api/map/u1/nodes/clone-src/clone",
      payload: clonePayload("math"),
    });
    assert.equal(reused.statusCode, 409, reused.body);
    assert.equal(reused.json().code, "IDEMPOTENCY_KEY_REUSED");
    assert.equal(mapService.getRevision("u1"), 1);
  });

  it("accepts the idempotency key from the request header too", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/map/u1/nodes",
      headers: { "idempotency-key": "header-key" },
      payload: payload("请求头键", { expected_revision: 0 }),
    });
    assert.equal(res.statusCode, 200, res.body);
    const replay = await app.inject({
      method: "POST",
      url: "/api/map/u1/nodes",
      headers: { "idempotency-key": "header-key" },
      payload: payload("请求头键", { expected_revision: 0 }),
    });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(mapService.getRevision("u1"), 1);
  });
});
