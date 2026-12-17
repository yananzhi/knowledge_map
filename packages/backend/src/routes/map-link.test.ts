/**
 * Routes: POST /nodes/:parentId/link + DELETE /nodes/:nodeId (V15 软链接）
 *
 * 只覆盖零副作用路径（400/404/409 dry-run）：成功路径会触发模块级
 * gitStateService 快照（真实 config.dataDir），按既有惯例不在路由层测，
 * 成功逻辑由服务层单测覆盖。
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

const TEST_DIR = path.join(process.cwd(), "data-test-map-link-routes");

async function initTree(mapService: MapService): Promise<void> {
  await mapService.initUser("user1", [
    { id: "math", label: "数学" },
    { id: "physics", label: "物理" },
  ]);
  await mapService.addNode("user1", "math", { id: "math-density", label: "密度", parent: "math" });
  await mapService.addNode("user1", "physics", {
    id: "physics-solid-pressure",
    label: "固体压强",
    parent: "physics",
  });
  await (mapService as unknown as Record<string, Function>).addLinkNode("user1", "physics-solid-pressure", {
    id: "pressure-density-link",
    label: "前置：密度",
    link_target: "math-density",
  });
}

describe("Map link routes", () => {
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
    await initTree(mapService);
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("POST link 缺 target_id → 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/map/user1/nodes/physics-solid-pressure/link",
      payload: { label: "x" },
    });
    assert.equal(res.statusCode, 400);
  });

  it("POST link 缺 label → 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/map/user1/nodes/physics-solid-pressure/link",
      payload: { target_id: "math-density" },
    });
    assert.equal(res.statusCode, 400);
  });

  it("POST link 非法 target_id → 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/map/user1/nodes/physics-solid-pressure/link",
      payload: { target_id: "BAD_ID", label: "x" },
    });
    assert.equal(res.statusCode, 400);
  });

  it("POST link 目标不存在 → 404（零写盘）", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/map/user1/nodes/physics-solid-pressure/link",
      payload: { target_id: "no-such-node", label: "x" },
    });
    assert.equal(res.statusCode, 404, res.body);
  });

  it("POST link 父不存在 → 404", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/map/user1/nodes/no-such-parent/link",
      payload: { target_id: "math-density", label: "x" },
    });
    assert.equal(res.statusCode, 404, res.body);
  });

  it("POST link link-to-link → 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/map/user1/nodes/math/link",
      payload: { target_id: "pressure-density-link", label: "套娃" },
    });
    assert.equal(res.statusCode, 400, res.body);
  });

  it("POST link stale expected_revision → 409 revision_conflict", async () => {
    const stale = mapService.getRevision("user1");
    mapService.bumpRevision("user1");
    const res = await app.inject({
      method: "POST",
      url: "/api/map/user1/nodes/math/link",
      payload: { target_id: "math-density", label: "x", expected_revision: stale },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, "revision_conflict");
  });

  it("DELETE 有引用真节点（无 force）→ 409 HAS_REFERRERS 明细 + revision 基线（零写盘）", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: "/api/map/user1/nodes/math-density",
    });
    assert.equal(res.statusCode, 409, res.body);
    const body = res.json() as { code: string; referrers: Array<{ linkId: string }>; revision: number };
    assert.equal(body.code, "HAS_REFERRERS");
    assert.equal(body.referrers.length, 1);
    assert.equal(body.referrers[0].linkId, "pressure-density-link");
    assert.equal(typeof body.revision, "number", "409 必须带 revision 基线（force 重试做 expected_revision）");
    // dry-run：节点还在
    assert.ok(await fse.pathExists(path.join(TEST_DIR, "user1", "nodes", "math-density", "node.json")));
  });

  it("DELETE 名单不全 → 409 差量（只列未确认的新引用，零写盘）", async () => {
    await (mapService as unknown as Record<string, Function>).addLinkNode("user1", "math", {
      id: "second-link",
      label: "第二个引用",
      link_target: "math-density",
    });
    const res = await app.inject({
      method: "DELETE",
      url: "/api/map/user1/nodes/math-density",
      payload: { force: ["pressure-density-link"] },
    });
    assert.equal(res.statusCode, 409, res.body);
    const body = res.json() as { code: string; referrers: Array<{ linkId: string }> };
    assert.equal(body.code, "HAS_REFERRERS");
    assert.deepEqual(body.referrers.map((r) => r.linkId), ["second-link"]);
    // 差量 409 不写盘
    assert.ok(await fse.pathExists(path.join(TEST_DIR, "user1", "nodes", "math-density", "node.json")));
  });

  it("DELETE 不存在节点 → 404", async () => {
    const res = await app.inject({ method: "DELETE", url: "/api/map/user1/nodes/no-such-node" });
    assert.equal(res.statusCode, 404, res.body);
  });

  it("DELETE 有子节点的真节点 → 400", async () => {
    const res = await app.inject({ method: "DELETE", url: "/api/map/user1/nodes/physics" });
    assert.equal(res.statusCode, 400, res.body);
  });
});
