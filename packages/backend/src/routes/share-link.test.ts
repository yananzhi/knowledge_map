import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import AdmZip from "adm-zip";
import { shareRoutes } from "./share.js";
import { MapService } from "../services/map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-share-link-routes");
const USER = "user1";

let app: Fastify.FastifyInstance;
let mapService: MapService;

function manifestOf(res: { rawPayload: Buffer }): Record<string, unknown> {
  const zip = new AdmZip(res.rawPayload);
  const entry = zip.getEntry("manifest.json");
  assert.ok(entry);
  return JSON.parse(entry.getData().toString("utf-8")) as Record<string, unknown>;
}

beforeEach(async () => {
  await removeDirWithRetry(TEST_DIR);
  await fse.ensureDir(TEST_DIR);
  app = Fastify();
  app.register(cors, { origin: true });
  app.addContentTypeParser("application/zip", { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });
  mapService = new MapService(TEST_DIR);
  app.decorate("mapService", mapService);
  await app.register(shareRoutes);
  await app.ready();

  await mapService.initUser(USER, [
    { id: "math", label: "数学" },
    { id: "physics", label: "物理" },
  ]);
  await mapService.addNode(USER, "math", {
    id: "math-density", label: "密度", parent: "math",
    status: "unvisited", children: [], relations: [], tags: [], level: "general",
    node_type: "knowledge", html_files: [],
  });
  await mapService.addHtmlFile(USER, "math-density", "math-density.html", "<h1>密度</h1>");
  await mapService.addNode(USER, "physics", {
    id: "physics-solid-pressure", label: "固体压强", parent: "physics",
    status: "unvisited", children: [], relations: [], tags: [], level: "general",
    node_type: "knowledge", html_files: [],
  });
  await (mapService as unknown as Record<string, Function>).addLinkNode(USER, "physics-solid-pressure", {
    id: "pressure-density-link", label: "前置：密度", link_target: "math-density",
  });
});

afterEach(async () => {
  await app.close();
  await removeDirWithRetry(TEST_DIR);
});

describe("share export ?link_mode=", () => {
  it("缺省 keep：manifest.link_mode=keep，link 原样", async () => {
    const res = await app.inject({ method: "GET", url: `/api/share/${USER}/export/physics-solid-pressure` });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(manifestOf(res).link_mode ?? "keep", "keep");
  });

  it("materialize：manifest 注记 + link 换实体", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/share/${USER}/export/physics-solid-pressure?link_mode=materialize`,
    });
    assert.equal(res.statusCode, 200, res.body);
    const manifest = manifestOf(res);
    assert.equal(manifest.link_mode, "materialize");
    assert.deepEqual(manifest.materialized_ids, ["pressure-density-link"]);
    const zip = new AdmZip(res.rawPayload);
    const nodeJson = JSON.parse(
      zip.getEntry("nodes/pressure-density-link/node.json")!.getData().toString("utf-8"),
    ) as Record<string, unknown>;
    assert.equal(nodeJson.link_target, null);
    assert.ok(zip.getEntry("nodes/pressure-density-link/math-density.html"), "目标页应拷入");
  });

  it("skeleton：manifest 注记 + link 退化空节点", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/share/${USER}/export/physics-solid-pressure?link_mode=skeleton`,
    });
    assert.equal(res.statusCode, 200, res.body);
    const manifest = manifestOf(res);
    assert.equal(manifest.link_mode, "skeleton");
    assert.deepEqual(manifest.skeleton_ids, ["pressure-density-link"]);
    const zip = new AdmZip(res.rawPayload);
    const nodeJson = JSON.parse(
      zip.getEntry("nodes/pressure-density-link/node.json")!.getData().toString("utf-8"),
    ) as Record<string, unknown>;
    assert.equal(nodeJson.link_target, null);
    assert.equal(
      zip.getEntries().filter((e) => e.entryName.startsWith("nodes/pressure-density-link/") && e.entryName.endsWith(".html")).length,
      0,
    );
  });

  it("非法 link_mode → 400", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/share/${USER}/export/physics-solid-pressure?link_mode=explode`,
    });
    assert.equal(res.statusCode, 400);
  });

  it("export-full 同样支持 link_mode", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/share/${USER}/export-full?link_mode=skeleton`,
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(manifestOf(res).link_mode, "skeleton");
  });

  it("export-preview returns stats/digest and export enforces expected_digest", async () => {
    const previewRes = await app.inject({
      method: "GET",
      url: `/api/share/${USER}/export-preview/physics-solid-pressure?link_mode=materialize`,
    });
    assert.equal(previewRes.statusCode, 200, previewRes.body);
    const preview = previewRes.json() as {
      root_id: string;
      link_mode: string;
      package_digest: string;
      node_count: number;
      materialized_count: number;
      entry_count: number;
    };
    assert.equal(preview.root_id, "physics-solid-pressure");
    assert.equal(preview.link_mode, "materialize");
    assert.equal(preview.node_count, 2);
    assert.equal(preview.materialized_count, 1);
    assert.match(preview.package_digest, /^[a-f0-9]{64}$/);
    assert.ok(preview.entry_count >= 3);

    const okRes = await app.inject({
      method: "GET",
      url: `/api/share/${USER}/export/physics-solid-pressure?link_mode=materialize&expected_digest=${preview.package_digest}`,
    });
    assert.equal(okRes.statusCode, 200, okRes.body);

    const invalidRes = await app.inject({
      method: "GET",
      url: `/api/share/${USER}/export/physics-solid-pressure?expected_digest=not-a-digest`,
    });
    assert.equal(invalidRes.statusCode, 400);

    await mapService.addHtmlFile(
      USER,
      "math-density",
      "math-density.html",
      "<h1>changed after preview</h1>",
    );
    const staleRes = await app.inject({
      method: "GET",
      url: `/api/share/${USER}/export/physics-solid-pressure?link_mode=materialize&expected_digest=${preview.package_digest}`,
    });
    assert.equal(staleRes.statusCode, 409, staleRes.body);
    assert.match(staleRes.body, /导出内容已变化/);

    const missingRes = await app.inject({
      method: "GET",
      url: `/api/share/${USER}/export-preview/no-such-node`,
    });
    assert.equal(missingRes.statusCode, 404);

    const badModeRes = await app.inject({
      method: "GET",
      url: `/api/share/${USER}/export-preview/physics-solid-pressure?link_mode=explode`,
    });
    assert.equal(badModeRes.statusCode, 400);
  });
});
