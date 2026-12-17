import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import { pageRoutes } from "./pages.js";
import { MapService } from "../services/map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-pages-link");
const DATA_DIR = path.join(TEST_DIR, "data");

describe("Pages API link proxies (V15)", () => {
  let app: Fastify.FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(DATA_DIR);

    app = Fastify({ logger: false });
    app.decorate("mapService", new MapService(DATA_DIR));
    await app.register(pageRoutes);
    await app.ready();

    // 真节点 math-density（有页）+ link（无页，link_target 指向真节点）
    const realDir = path.join(DATA_DIR, "default", "nodes", "math-density");
    await fse.ensureDir(realDir);
    await fse.writeFile(path.join(realDir, "math-density.html"), "<h1>密度</h1>");
    await fse.writeJson(path.join(realDir, "node.json"), {
      id: "math-density",
      label: "密度",
      link_target: null,
    });
    const linkDir = path.join(DATA_DIR, "default", "nodes", "pressure-density-link");
    await fse.ensureDir(linkDir);
    await fse.writeJson(path.join(linkDir, "node.json"), {
      id: "pressure-density-link",
      label: "前置：密度",
      link_target: "math-density",
    });
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("经 linkId 能打开 target 同名页（URL 形状不变）", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/pages/default/pressure-density-link/math-density.html",
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, "<h1>密度</h1>");
  });

  it("link 目标缺失 → 404（不炸）", async () => {
    const linkDir = path.join(DATA_DIR, "default", "nodes", "orphan-link");
    await fse.ensureDir(linkDir);
    await fse.writeJson(path.join(linkDir, "node.json"), {
      id: "orphan-link",
      label: "孤儿",
      link_target: "no-such-node",
    });
    const res = await app.inject({
      method: "GET",
      url: "/api/pages/default/orphan-link/whatever.html",
    });
    assert.equal(res.statusCode, 404);
  });

  it("versions 批量端点：link 走目标目录 stat（不误报 needsRefresh）", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/pages/default/versions",
      payload: { files: [{ nodeId: "pressure-density-link", file: "math-density.html" }] },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { versions: Record<string, string | null> };
    const v = body.versions["pressure-density-link/math-density.html"];
    assert.ok(typeof v === "string" && /^\d+(\.\d+)?-\d+$/.test(v), `link 应返回目标文件的 mtime-size，实际: ${v}`);

    const targetRes = await app.inject({
      method: "POST",
      url: "/api/pages/default/versions",
      payload: { files: [{ nodeId: "math-density", file: "math-density.html" }] },
    });
    assert.equal(
      (targetRes.json() as { versions: Record<string, string | null> }).versions["math-density/math-density.html"],
      v,
      "link 的版本必须与目标一致（同一文件）",
    );
  });
});
