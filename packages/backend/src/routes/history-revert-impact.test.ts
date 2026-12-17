import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../_test-utils.js";
import { historyRoutes } from "./history-routes.js";
import { GitStateService } from "../services/git-state-service.js";
import { MapService } from "../services/map-service.js";
import {
  clearRevertImpactCheckersForTest,
  registerRevertImpactChecker,
} from "../services/knowledge-maps/revert-impact.js";

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-revert-impact");
const USER = "default";

function mapService(): MapService {
  return new MapService(TEST_DIR);
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorate("mapService", mapService());
  app.decorate("dataRoot", TEST_DIR);
  await app.register(historyRoutes);
  await app.ready();
  return app;
}

async function seedRepo(): Promise<{ initial: string; changed: string }> {
  const userDir = path.join(TEST_DIR, USER);
  await fse.outputJson(path.join(userDir, "map.json"), {
    id: "root",
    label: "数学",
    _version: CURRENT_DATA_VERSION,
    _migration_failed: false,
    children: [],
  });
  await fse.outputJson(path.join(userDir, "nodes", "a", "node.json"), {
    id: "a",
    label: "a",
    children: [],
    _version: CURRENT_DATA_VERSION,
  });
  const git = new GitStateService(TEST_DIR);
  await git.ensureRepo(USER);
  const initial = (await git.getHeadCommit(USER)).fullHash;
  await fse.writeJson(path.join(userDir, "nodes", "a", "node.json"), {
    id: "a",
    label: "changed",
    children: [],
    _version: CURRENT_DATA_VERSION,
  });
  await git.autoCommit(USER, "change: a");
  const changed = (await git.getHeadCommit(USER)).fullHash;
  return { initial, changed };
}

describe("routes/history revert impact (I05.2)", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    clearRevertImpactCheckersForTest();
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    clearRevertImpactCheckersForTest();
    await removeDirWithRetry(TEST_DIR);
  });

  it("无检查器 → 回退照旧成功", async () => {
    const { initial } = await seedRepo();
    const res = await app.inject({
      method: "POST",
      url: `/api/history/${USER}/revert-to`,
      payload: { commitHash: initial },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().success, true);
  });

  it("非法 commitHash → 400，不触碰仓库", async () => {
    const { changed } = await seedRepo();
    const res = await app.inject({
      method: "POST",
      url: `/api/history/${USER}/revert-to`,
      payload: { commitHash: "--output=injected" },
    });
    assert.equal(res.statusCode, 400, res.body);
    const head = await new GitStateService(TEST_DIR).getHeadCommit(USER);
    assert.equal(head.fullHash, changed);
  });

  it("阻断检查器 → 409 REVERT_BLOCKED，HEAD 不变", async () => {
    const { initial, changed } = await seedRepo();
    registerRevertImpactChecker(() => [
      {
        code: "moved-object",
        message: "节点已移入函数专题",
        blocking: true,
        operation_id: "op-1",
        paths: ["nodes/a/node.json"],
      },
    ]);
    const res = await app.inject({
      method: "POST",
      url: `/api/history/${USER}/revert-to`,
      payload: { commitHash: initial },
    });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json().code, "REVERT_BLOCKED");
    assert.equal(res.json().impacts[0].code, "moved-object");
    const head = await new GitStateService(TEST_DIR).getHeadCommit(USER);
    assert.equal(head.fullHash, changed);
  });

  it("force=true → 阻断也执行，响应带 impacts", async () => {
    const { initial, changed } = await seedRepo();
    registerRevertImpactChecker(() => [
      {
        code: "moved-object",
        message: "节点已移入函数专题",
        blocking: true,
        operation_id: "op-1",
        paths: ["nodes/a/node.json"],
      },
    ]);
    const res = await app.inject({
      method: "POST",
      url: `/api/history/${USER}/revert-to`,
      payload: { commitHash: initial, force: true },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().impacts[0].code, "moved-object");
    const head = await new GitStateService(TEST_DIR).getHeadCommit(USER);
    assert.notEqual(head.fullHash, changed);
    const node = await fse.readJson(path.join(TEST_DIR, USER, "nodes", "a", "node.json"));
    assert.equal(node.label, "a");
  });
});
