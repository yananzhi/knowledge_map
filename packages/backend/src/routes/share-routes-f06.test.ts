import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import AdmZip from "adm-zip";
import Fastify, { type FastifyInstance } from "fastify";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../_test-utils.js";
import { shareRoutes } from "./share.js";
import { registerMapScopeHook, rewriteExplicitMapRequest } from "./request-scope.js";
import {
  archiveMap,
  ensureCatalog,
  registerMap,
} from "../services/knowledge-maps/catalog-service.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";
import { readOperation } from "../services/knowledge-maps/operation-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-share-f06-routes");
const USER = "default";
const SOURCE = "map-math";
const TARGET = "map-functions";

function layout() {
  return resolveLayout(TEST_DIR);
}

function space() {
  return resolveDataSpace(layout(), USER);
}

function packageBuffer(options: { wrongbook?: boolean } = {}): Buffer {
  const zip = new AdmZip();
  zip.addFile(
    "manifest.json",
    Buffer.from(
      JSON.stringify({
        format_version: 2,
        data_version: CURRENT_DATA_VERSION,
        root_id: "a",
        kind: "subtree",
        exported_at: "2026-01-01T00:00:00.000Z",
        link_mode: "keep",
      }),
    ),
  );
  zip.addFile(
    "nodes/a/node.json",
    Buffer.from(
      JSON.stringify({
        id: "a",
        label: "函数",
        children: [],
        html_files: ["intro.html"],
        _version: CURRENT_DATA_VERSION,
      }),
    ),
  );
  zip.addFile("nodes/a/intro.html", Buffer.from("<h1>A</h1>"));
  if (options.wrongbook) {
    zip.addFile(
      "nodes/a/wrongbook.json",
      Buffer.from(JSON.stringify({ _version: 1, parent_node_id: "a", entries: [{}] })),
    );
  }
  return zip.toBuffer();
}

async function seed(): Promise<void> {
  await ensureCatalog({
    layout: layout(),
    userId: USER,
    firstMap: { id: SOURCE, name: "数学", legacy: true },
    now: "2026-01-01T00:00:00.000Z",
  });
  await registerMap(layout(), USER, { name: "函数专题", requestedId: TARGET });
  for (const mapId of [SOURCE, TARGET]) {
    await fse.outputJson(path.join(space().mapDirOf(mapId), "map.json"), {
      id: "root",
      label: mapId,
      _version: CURRENT_DATA_VERSION,
      _migration_failed: false,
      children: [],
    });
  }
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, rewriteUrl: rewriteExplicitMapRequest });
  app.addContentTypeParser("application/zip", { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });
  await registerMapScopeHook(app, TEST_DIR);
  await app.register(shareRoutes);
  await app.ready();
  return app;
}

function url(suffix: string): string {
  return `/api/users/${USER}/maps/${TARGET}/share/${suffix}`;
}

async function preview(app: FastifyInstance, zip: Buffer, parentId = "root") {
  const res = await app.inject({
    method: "POST",
    url: `${url("preview")}?parent_id=${parentId}`,
    headers: { "content-type": "application/zip" },
    payload: zip,
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}

async function importZip(
  app: FastifyInstance,
  zip: Buffer,
  opts: { parentId?: string; operationId?: string; token?: string },
) {
  const query = new URLSearchParams();
  query.set("parent_id", opts.parentId ?? "root");
  if (opts.operationId) query.set("operation_id", opts.operationId);
  if (opts.token) query.set("preview_token", opts.token);
  return app.inject({
    method: "POST",
    url: `${url("import")}?${query.toString()}`,
    headers: { "content-type": "application/zip" },
    payload: zip,
  });
}

describe("routes/share F06 预览绑定与导入", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await seed();
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("预览返回目标地图/父节点/摘要/令牌/忽略项", async () => {
    const zip = packageBuffer({ wrongbook: true });
    const previewBody = await preview(app, zip);
    assert.equal(previewBody.target_map_id, TARGET);
    assert.equal(previewBody.target_map_name, "函数专题");
    assert.equal(previewBody.parent_id, "root");
    assert.match(previewBody.package_digest, /^[a-f0-9]{64}$/);
    assert.ok(previewBody.operation_id);
    assert.ok(previewBody.preview_token);
    assert.equal(previewBody.ignored_personal_files, 1);
  });

  it("带正确绑定导入成功，操作 completed，结果 sidecar 可读，节点落盘", async () => {
    const zip = packageBuffer();
    const previewBody = await preview(app, zip);
    const res = await importZip(app, zip, {
      operationId: previewBody.operation_id,
      token: previewBody.preview_token,
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.operation_id, previewBody.operation_id);

    const operation = await readOperation(space(), previewBody.operation_id);
    assert.equal(operation?.status, "completed");
    assert.equal(operation?.target_snapshot?.status, "recorded");
    assert.ok(await fse.pathExists(space().operationResultPathOf(previewBody.operation_id)));

    const map = await fse.readJson(path.join(space().mapDirOf(TARGET), "map.json"));
    assert.equal(map.children.length, 1);
    assert.ok(await fse.pathExists(path.join(space().mapDirOf(TARGET), "nodes", body.id_map.a, "intro.html")));
  });

  it("已完成重试返回同一结果，不重复新增节点", async () => {
    const zip = packageBuffer();
    const previewBody = await preview(app, zip);
    const first = await importZip(app, zip, {
      operationId: previewBody.operation_id,
      token: previewBody.preview_token,
    });
    assert.equal(first.statusCode, 200, first.body);
    const second = await importZip(app, zip, {
      operationId: previewBody.operation_id,
      token: previewBody.preview_token,
    });
    assert.equal(second.statusCode, 200, second.body);
    assert.deepEqual(second.json().id_map, first.json().id_map);
    const map = await fse.readJson(path.join(space().mapDirOf(TARGET), "map.json"));
    assert.equal(map.children.length, 1);
  });

  it("错误 token → 404 PREVIEW_NOT_FOUND", async () => {
    const zip = packageBuffer();
    const previewBody = await preview(app, zip);
    const res = await importZip(app, zip, {
      operationId: previewBody.operation_id,
      token: "wrong",
    });
    assert.equal(res.statusCode, 404, res.body);
    assert.equal(res.json().code, "PREVIEW_NOT_FOUND");
  });

  it("ZIP 变化后复用旧预览 → 409 PREVIEW_STALE", async () => {
    const firstZip = packageBuffer();
    const previewBody = await preview(app, firstZip);
    const changedZip = packageBuffer({ wrongbook: true });
    const res = await importZip(app, changedZip, {
      operationId: previewBody.operation_id,
      token: previewBody.preview_token,
    });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json().code, "PREVIEW_STALE");
  });

  it("父节点/地图在预览后变化 → 409 PREVIEW_STALE", async () => {
    const zip = packageBuffer();
    const previewBody = await preview(app, zip);
    const mapPath = path.join(space().mapDirOf(TARGET), "map.json");
    const map = await fse.readJson(mapPath);
    map.children.push({ id: "other", label: "other", ref: "nodes/other/node.json" });
    await fse.writeJson(mapPath, map);
    const res = await importZip(app, zip, {
      operationId: previewBody.operation_id,
      token: previewBody.preview_token,
    });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json().code, "PREVIEW_STALE");
  });

  it("目标地图归档 → 409 MAP_ARCHIVED", async () => {
    const zip = packageBuffer();
    const previewBody = await preview(app, zip);
    await archiveMap(layout(), USER, TARGET);
    const res = await importZip(app, zip, {
      operationId: previewBody.operation_id,
      token: previewBody.preview_token,
    });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json().code, "MAP_ARCHIVED");
  });

  it("旧客户端不带 operation_id → 仍可导入（零回归）", async () => {
    const zip = packageBuffer();
    const res = await importZip(app, zip, {});
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().operation_id, undefined);
    const map = await fse.readJson(path.join(space().mapDirOf(TARGET), "map.json"));
    assert.equal(map.children.length, 1);
  });
});
