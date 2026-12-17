import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import fse from "fs-extra";
import path from "node:path";
import { simpleGit } from "simple-git";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "../services/map-service.js";
import { historyRoutes } from "./history-routes.js";
import { registerMapScopeHook, rewriteExplicitMapRequest } from "./request-scope.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";
import {
  FIXTURE_MAP_A,
  FIXTURE_MAP_B,
  createTwoMapsV1,
} from "../test-cases/_fixtures/multi-map/fixtures.js";

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-history-scope");

async function commitIn(dir: string, file: string, message: string): Promise<void> {
  const git = simpleGit(dir);
  await git.init();
  await git.addConfig("user.name", "Fixture");
  await git.addConfig("user.email", "fixture@example.com");
  await fse.writeFile(path.join(dir, file), message);
  await git.add("-A");
  await git.commit(message);
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, rewriteUrl: rewriteExplicitMapRequest });
  await registerMapScopeHook(app, TEST_DIR);
  app.decorate("mapService", new MapService(TEST_DIR));
  await app.register(historyRoutes);
  await app.ready();
  return app;
}

describe("routes/map-scope history（提交按图隔离）", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await createTwoMapsV1(TEST_DIR);
    const space = resolveDataSpace(resolveLayout(TEST_DIR), "default");
    await commitIn(space.mapDirOf(FIXTURE_MAP_A), "a-marker.txt", "COMMIT-TOKEN-A");
    await commitIn(space.mapDirOf(FIXTURE_MAP_B), "b-marker.txt", "COMMIT-TOKEN-B");
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("A/B 历史列表各自只含本图提交；旧地址读兼容图", async () => {
    const a = await app.inject({
      method: "GET",
      url: `/api/users/default/maps/${FIXTURE_MAP_A}/history/commits`,
    });
    const b = await app.inject({
      method: "GET",
      url: `/api/users/default/maps/${FIXTURE_MAP_B}/history/commits`,
    });
    assert.equal(a.statusCode, 200, a.body);
    assert.equal(b.statusCode, 200, b.body);

    const msgsA = a.json().commits.map((c: { message: string }) => c.message).join("\n");
    const msgsB = b.json().commits.map((c: { message: string }) => c.message).join("\n");
    assert.match(msgsA, /COMMIT-TOKEN-A/);
    assert.doesNotMatch(msgsA, /COMMIT-TOKEN-B/);
    assert.match(msgsB, /COMMIT-TOKEN-B/);
    assert.doesNotMatch(msgsB, /COMMIT-TOKEN-A/);

    const legacy = await app.inject({ method: "GET", url: "/api/history/default/commits" });
    assert.equal(legacy.statusCode, 200, legacy.body);
    assert.match(legacy.json().commits.map((c: { message: string }) => c.message).join("\n"), /COMMIT-TOKEN-A/);
  });

  it("历史文件读取只接受本图提交", async () => {
    const bList = await app.inject({
      method: "GET",
      url: `/api/users/default/maps/${FIXTURE_MAP_B}/history/commits`,
    });
    const bHash = bList.json().commits[0].fullHash as string;
    const bFile = await app.inject({
      method: "GET",
      url: `/api/users/default/maps/${FIXTURE_MAP_B}/history/file/${bHash}/b-marker.txt`,
    });
    assert.equal(bFile.statusCode, 200, bFile.body);
    assert.match(bFile.body, /COMMIT-TOKEN-B/);

    // 用 B 的提交去读 A 的仓库：A 中没有该提交 → 404/400，绝不能读到内容
    const cross = await app.inject({
      method: "GET",
      url: `/api/users/default/maps/${FIXTURE_MAP_A}/history/file/${bHash}/b-marker.txt`,
    });
    assert.notEqual(cross.statusCode, 200);
  });
});
