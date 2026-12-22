/**
 * 交叉功能测试 CC4 — 破坏性编辑的乐观 revision 校验
 *
 * 守护不变式：move / clone / batch-delete 接受可选 expected_revision；当客户端
 * 持有的 revision 与当前服务端 revision 不一致时（说明树已被别的操作改过），
 * 返回 409 revision_conflict，防止基于过时树做破坏性操作（误删/误移）。
 * 不传 expected_revision 时跳过校验（向后兼容）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import { mapRoutes } from "./map.js";
import { MapService } from "../services/map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-cc4-revision-conflict");

describe("CC4 optimistic revision conflict on destructive edits", () => {
  let app: FastifyInstance;
  let mapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    app = Fastify({ logger: false });
    (app as any).mapService = mapService;
    app.register(cors, { origin: true });
    await app.register(mapRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  async function seed(): Promise<void> {
    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);
    await mapService.addNode("user1", "math", { id: "math-child", label: "子" });
  }

  it("move with stale expected_revision returns 409 revision_conflict", async () => {
    await seed();
    const staleRevision = mapService.getRevision("user1"); // 0
    // Another operation bumps the revision after the client read it.
    mapService.bumpRevision("user1");
    mapService.bumpRevision("user1");

    const res = await app.inject({
      method: "POST",
      url: "/api/map/user1/nodes/math-child/move",
      payload: { new_parent_id: "math", expected_revision: staleRevision },
    });
    assert.equal(res.statusCode, 409);
    const body = res.json();
    assert.equal(body.error, "revision_conflict");
    assert.equal(body.current_revision, 2);
  });

  it("move with current expected_revision succeeds", async () => {
    await seed();
    mapService.bumpRevision("user1"); // client read revision AFTER this bump
    const current = mapService.getRevision("user1");

    const res = await app.inject({
      method: "POST",
      url: "/api/map/user1/nodes/math-child/move",
      payload: { new_parent_id: "math", expected_revision: current },
    });
    assert.equal(res.statusCode, 200, res.body);
  });

  it("move without expected_revision skips check (backward compatible)", async () => {
    await seed();
    mapService.bumpRevision("user1"); // revision changed, but client sends none

    const res = await app.inject({
      method: "POST",
      url: "/api/map/user1/nodes/math-child/move",
      payload: { new_parent_id: "math" },
    });
    assert.equal(res.statusCode, 200, res.body);
  });

  it("batch-delete with stale expected_revision returns 409", async () => {
    await seed();
    const stale = mapService.getRevision("user1");
    mapService.bumpRevision("user1");

    const res = await app.inject({
      method: "POST",
      url: "/api/map/user1/nodes/batch-delete",
      payload: { node_ids: ["math-child"], expected_revision: stale },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, "revision_conflict");
  });

  it("clone with stale expected_revision returns 409", async () => {
    await seed();
    const stale = mapService.getRevision("user1");
    mapService.bumpRevision("user1");

    const res = await app.inject({
      method: "POST",
      url: "/api/map/user1/nodes/math-child/clone",
      payload: { target_parent_id: "math", expected_revision: stale },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, "revision_conflict");
  });

  it("add node with stale expected_revision returns 409 and writes nothing", async () => {
    await seed();
    const stale = mapService.getRevision("user1");
    mapService.bumpRevision("user1");

    const res = await app.inject({
      method: "POST",
      url: "/api/map/user1/nodes",
      payload: {
        parentId: "math",
        node: { id: "stale-add", label: "不应创建" },
        expected_revision: stale,
      },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, "revision_conflict");
    assert.equal(res.json().current_revision, 1);
    await assert.rejects(() => mapService.readNode("user1", "stale-add"));
  });

  it("add node with current expected_revision succeeds and bumps once", async () => {
    await seed();
    const current = mapService.getRevision("user1");
    const res = await app.inject({
      method: "POST",
      url: "/api/map/user1/nodes",
      payload: {
        parentId: "math",
        node: { id: "fresh-add", label: "新节点" },
        expected_revision: current,
      },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await mapService.readNode("user1", "fresh-add")).label, "新节点");
    assert.equal(mapService.getRevision("user1"), current + 1);
  });
});
