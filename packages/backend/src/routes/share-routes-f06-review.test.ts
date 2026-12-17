/**
 * share-routes-f06-review.test.ts — F06 独立评审的怀疑点回归用例。
 *
 * 每个用例断言的是**正确行为**（怀疑点是 bug 时，修复前必然失败）：
 *   · 校验期错误不应把 prepared 操作打成 failed（否则正确重试永久 409）
 *   · 已完成操作在结果 sidecar 丢失时不得被降级为 failed
 *   · 结果 sidecar 必须按 PlanForkResult 校验，不能把坏数据当结果返回
 *   · 预览绑定必须包含 id_prefix（否则预览承诺的编号与实际写入不一致）
 *   · 同一 operationId 并发导入只能落一次（幂等）
 *   · 已完成重试返回的 commit_hash 应与首次一致
 */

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
  ensureCatalog,
  registerMap,
} from "../services/knowledge-maps/catalog-service.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";
import { readOperation } from "../services/knowledge-maps/operation-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-share-f06-review");
const USER = "default";
const SOURCE = "map-math";
const TARGET = "map-functions";

function layout() {
  return resolveLayout(TEST_DIR);
}

function space() {
  return resolveDataSpace(layout(), USER);
}

function packageBuffer(): Buffer {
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

async function preview(app: FastifyInstance, zip: Buffer, extraQuery = "") {
  const res = await app.inject({
    method: "POST",
    url: `${url("preview")}?parent_id=root${extraQuery}`,
    headers: { "content-type": "application/zip" },
    payload: zip,
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}

async function importZip(
  app: FastifyInstance,
  zip: Buffer,
  opts: { operationId?: string; token?: string; idPrefix?: string },
) {
  const query = new URLSearchParams();
  query.set("parent_id", "root");
  if (opts.idPrefix) query.set("id_prefix", opts.idPrefix);
  if (opts.operationId) query.set("operation_id", opts.operationId);
  if (opts.token) query.set("preview_token", opts.token);
  return app.inject({
    method: "POST",
    url: `${url("import")}?${query.toString()}`,
    headers: { "content-type": "application/zip" },
    payload: zip,
  });
}

async function targetChildren(): Promise<unknown[]> {
  const map = await fse.readJson(path.join(space().mapDirOf(TARGET), "map.json"));
  return map.children as unknown[];
}

describe("routes/share F06 评审怀疑点", () => {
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

  it("错误 token 之后用正确 token 重试应能成功（校验期错误不得把操作判死）", async () => {
    const zip = packageBuffer();
    const p = await preview(app, zip);
    const bad = await importZip(app, zip, { operationId: p.operation_id, token: "wrong" });
    assert.equal(bad.statusCode, 404, bad.body);

    const retry = await importZip(app, zip, {
      operationId: p.operation_id,
      token: p.preview_token,
    });
    assert.equal(retry.statusCode, 200, retry.body);
    assert.equal((await targetChildren()).length, 1);
  });

  it("已完成但结果 sidecar 丢失：不改写 completed 状态", async () => {
    const zip = packageBuffer();
    const p = await preview(app, zip);
    const first = await importZip(app, zip, {
      operationId: p.operation_id,
      token: p.preview_token,
    });
    assert.equal(first.statusCode, 200, first.body);
    await fse.remove(space().operationResultPathOf(p.operation_id));

    const retry = await importZip(app, zip, {
      operationId: p.operation_id,
      token: p.preview_token,
    });
    assert.notEqual(retry.statusCode, 200, retry.body);
    const operation = await readOperation(space(), p.operation_id);
    assert.equal(operation?.status, "completed");
  });

  it("结果 sidecar 损坏时不得把坏数据当导入结果返回", async () => {
    const zip = packageBuffer();
    const p = await preview(app, zip);
    assert.equal(
      (await importZip(app, zip, { operationId: p.operation_id, token: p.preview_token })).statusCode,
      200,
    );
    await fse.writeJson(space().operationResultPathOf(p.operation_id), {
      version: 1,
      result: { bogus: true },
    });

    const retry = await importZip(app, zip, {
      operationId: p.operation_id,
      token: p.preview_token,
    });
    assert.notEqual(retry.statusCode, 200, retry.body);
  });

  it("预览绑定 id_prefix：导入换了前缀应判 stale", async () => {
    const zip = packageBuffer();
    const p = await preview(app, zip, "&id_prefix=x");
    assert.equal(p.proposed_id_map.a, "xa");

    const res = await importZip(app, zip, {
      operationId: p.operation_id,
      token: p.preview_token,
    });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json().code, "PREVIEW_STALE");
  });

  it("同一 operationId 并发导入只落一次，两次都返回同一结果", async () => {
    const zip = packageBuffer();
    const p = await preview(app, zip);
    const binding = { operationId: p.operation_id, token: p.preview_token };
    const [a, b] = await Promise.all([importZip(app, zip, binding), importZip(app, zip, binding)]);
    assert.equal(a.statusCode, 200, a.body);
    assert.equal(b.statusCode, 200, b.body);
    assert.deepEqual(a.json().id_map, b.json().id_map);
    assert.equal((await targetChildren()).length, 1);
  });

  it("已完成重试返回的 commit_hash 与首次一致", async () => {
    const zip = packageBuffer();
    const p = await preview(app, zip);
    const binding = { operationId: p.operation_id, token: p.preview_token };
    const first = await importZip(app, zip, binding);
    assert.equal(first.statusCode, 200, first.body);
    const second = await importZip(app, zip, binding);
    assert.equal(second.statusCode, 200, second.body);
    assert.ok(first.json().commit_hash, "首次导入应记录 pre-import 快照");
    assert.equal(second.json().commit_hash, first.json().commit_hash);
  });
});
