import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import { pageRoutes } from "./pages.js";
import { MapService } from "../services/map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-pages-api");
const DATA_DIR = path.join(TEST_DIR, "data");

describe("Pages API", () => {
  let app: Fastify.FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(DATA_DIR);

    app = Fastify({ logger: false });
    app.decorate("mapService", new MapService(DATA_DIR));
    await app.register(pageRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("serves root page from node directory", async () => {
    const nodeDir = path.join(DATA_DIR, "default", "nodes", "math-intro");
    await fse.ensureDir(nodeDir);
    await fse.writeFile(path.join(nodeDir, "math-intro.html"), "<h1>Hello</h1>");

    const res = await app.inject({
      method: "GET",
      url: "/api/pages/default/math-intro/math-intro.html",
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body, "<h1>Hello</h1>");
    assert.match(res.headers["content-type"], /text\/html/);
  });

  it("serves viz page from viz subdirectory", async () => {
    const vizDir = path.join(DATA_DIR, "default", "nodes", "math-intro", "viz");
    await fse.ensureDir(vizDir);
    await fse.writeFile(path.join(vizDir, "demo.html"), "<h1>Viz Demo</h1>");

    const res = await app.inject({
      method: "GET",
      url: "/api/pages/default/math-intro/viz/demo.html",
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body, "<h1>Viz Demo</h1>");
    assert.match(res.headers["content-type"], /text\/html/);
  });

  it("serves viz page with multi-segment node ID", async () => {
    const vizDir = path.join(DATA_DIR, "default", "nodes", "high-optics-straight-propagation-intro", "viz");
    await fse.ensureDir(vizDir);
    await fse.writeFile(path.join(vizDir, "light-straight-travel.html"), "<h1>Light Travel</h1>");

    const res = await app.inject({
      method: "GET",
      url: "/api/pages/default/high-optics-straight-propagation-intro/viz/light-straight-travel.html",
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body, "<h1>Light Travel</h1>");
  });

  it("waits for an in-progress map write before serving a page in domain mode", async () => {
    const nodeDir = path.join(DATA_DIR, "default", "nodes", "math-intro");
    await fse.ensureDir(nodeDir);
    await fse.writeFile(path.join(nodeDir, "math-intro.html"), "<h1>Stable</h1>");
    const svc = (app as unknown as { mapService: MapService }).mapService;
    const prevMode = process.env.KW_CONCURRENCY_MODE;
    process.env.KW_CONCURRENCY_MODE = "domain";
    try {
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const lockEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const writer = svc.withWriteLock("default", async () => {
        entered();
        await hold;
      });
      await lockEntered;

      const readPromise = app.inject({
        method: "GET",
        url: "/api/pages/default/math-intro/math-intro.html",
      });
      const early = await Promise.race([
        readPromise.then(() => "settled" as const),
        new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 80)),
      ]);
      assert.equal(early, "timeout", "page read must wait while an exclusive write gate is held");

      release();
      const res = await readPromise;
      await writer;
      assert.equal(res.statusCode, 200);
      assert.equal(res.body, "<h1>Stable</h1>");
    } finally {
      if (prevMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
      else process.env.KW_CONCURRENCY_MODE = prevMode;
    }
  });

  it("waits for an in-progress map write before answering version polling in domain mode", async () => {
    const nodeDir = path.join(DATA_DIR, "default", "nodes", "math-intro");
    await fse.ensureDir(nodeDir);
    await fse.writeFile(path.join(nodeDir, "math-intro.html"), "<h1>Stable</h1>");
    const svc = (app as unknown as { mapService: MapService }).mapService;
    const prevMode = process.env.KW_CONCURRENCY_MODE;
    process.env.KW_CONCURRENCY_MODE = "domain";
    try {
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const lockEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const writer = svc.withWriteLock("default", async () => {
        entered();
        await hold;
      });
      await lockEntered;
      const pollPromise = app.inject({
        method: "POST",
        url: "/api/pages/default/versions",
        payload: { files: [{ nodeId: "math-intro", file: "math-intro.html" }] },
      });
      const early = await Promise.race([
        pollPromise.then(() => "settled" as const),
        new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 80)),
      ]);
      assert.equal(early, "timeout", "version poll must wait while an exclusive write gate is held");
      release();
      const res = await pollPromise;
      await writer;
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(typeof res.json().versions["math-intro/math-intro.html"], "string");
    } finally {
      if (prevMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
      else process.env.KW_CONCURRENCY_MODE = prevMode;
    }
  });

  it("returns 404 for missing root page", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/pages/default/math-intro/math-intro.html",
    });

    assert.equal(res.statusCode, 404);
  });

  it("returns 404 for missing viz page", async () => {
    const nodeDir = path.join(DATA_DIR, "default", "nodes", "math-intro");
    await fse.ensureDir(nodeDir);

    const res = await app.inject({
      method: "GET",
      url: "/api/pages/default/math-intro/viz/nonexistent.html",
    });

    assert.equal(res.statusCode, 404);
  });

  it("rejects invalid userId", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/pages/bad%20user/math-intro/viz/demo.html",
    });

    assert.ok(res.statusCode === 400 || res.statusCode === 404);
  });

  it("rejects invalid nodeId", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/pages/default/MATH-INTRO/viz/demo.html",
    });

    assert.equal(res.statusCode, 400);
  });

  it("rejects invalid fileName with path traversal", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/pages/default/math-intro/../../etc/passwd",
    });

    // Fastify may 404 if route doesn't match, or 400 if validation catches it
    assert.ok(res.statusCode === 400 || res.statusCode === 404);
  });

  it("sets no-cache headers", async () => {
    const nodeDir = path.join(DATA_DIR, "default", "nodes", "math-intro");
    await fse.ensureDir(nodeDir);
    await fse.writeFile(path.join(nodeDir, "page.html"), "<p>test</p>");

    const res = await app.inject({
      method: "GET",
      url: "/api/pages/default/math-intro/page.html",
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["cache-control"], "no-cache, no-store, must-revalidate");
  });

  // ---------------------------------------------------------------------------
  // 归档 fallback（plan/tmp/2026-09-19-html-archive-design.md §4.1.1）
  // 不变量：URL 形状不变；归档页退出展示派生但**老链接仍 200**；顶层优先；
  //         非法文件名不会因为归档目录里有同名文件而变得可访问。
  // ---------------------------------------------------------------------------

  it("serves an archived page via its original URL (top-level miss → archive/ fallback)", async () => {
    const archiveDir = path.join(DATA_DIR, "default", "nodes", "math-intro", "archive");
    await fse.ensureDir(archiveDir);
    await fse.writeFile(path.join(archiveDir, "old-page.html"), "<h1>Archived</h1>");

    const res = await app.inject({
      method: "GET",
      url: "/api/pages/default/math-intro/old-page.html",
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body, "<h1>Archived</h1>");
    assert.match(res.headers["content-type"], /text\/html/);
  });

  it("prefers the top-level file when both top-level and archive/ have the same name", async () => {
    const nodeDir = path.join(DATA_DIR, "default", "nodes", "math-intro");
    const archiveDir = path.join(nodeDir, "archive");
    await fse.ensureDir(archiveDir);
    await fse.writeFile(path.join(nodeDir, "same.html"), "<h1>Top</h1>");
    await fse.writeFile(path.join(archiveDir, "same.html"), "<h1>Archived</h1>");

    const res = await app.inject({
      method: "GET",
      url: "/api/pages/default/math-intro/same.html",
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body, "<h1>Top</h1>", "顶层页面必须优先于归档页");
  });

  it("404 when the file exists neither at top level nor in archive/", async () => {
    await fse.ensureDir(path.join(DATA_DIR, "default", "nodes", "math-intro"));

    const res = await app.inject({
      method: "GET",
      url: "/api/pages/default/math-intro/nope.html",
    });

    assert.equal(res.statusCode, 404);
  });

  it("still 400 for an illegal file name even if a same-named file sits in archive/", async () => {
    const archiveDir = path.join(DATA_DIR, "default", "nodes", "math-intro", "archive");
    await fse.ensureDir(archiveDir);
    // 双后缀 = 历史 bug 产物；页面路由必须继续拒绝（归档不得绕过文件名正则）
    await fse.writeFile(path.join(archiveDir, "weird.name.html"), "<h1>weird</h1>");

    const res = await app.inject({
      method: "GET",
      url: "/api/pages/default/math-intro/weird.name.html",
    });

    assert.equal(res.statusCode, 400);
  });

  it("viz route does NOT fall back to archive/ (legacy route semantics unchanged)", async () => {
    const archiveDir = path.join(DATA_DIR, "default", "nodes", "math-intro", "archive");
    await fse.ensureDir(archiveDir);
    await fse.writeFile(path.join(archiveDir, "demo.html"), "<h1>Archived demo</h1>");

    const res = await app.inject({
      method: "GET",
      url: "/api/pages/default/math-intro/viz/demo.html",
    });

    assert.equal(res.statusCode, 404);
  });

  it("archived pages are NOT reported as available by the versions endpoint (top-level only)", async () => {
    const archiveDir = path.join(DATA_DIR, "default", "nodes", "math-intro", "archive");
    await fse.ensureDir(archiveDir);
    await fse.writeFile(path.join(archiveDir, "old-page.html"), "<h1>Archived</h1>");

    const res = await app.inject({
      method: "POST",
      url: "/api/pages/default/versions",
      payload: { files: [{ nodeId: "math-intro", file: "old-page.html" }] },
    });

    assert.equal(res.statusCode, 200);
    const body = res.json() as { versions: Record<string, string | null> };
    assert.equal(body.versions["math-intro/old-page.html"], null, "归档页不应被当成可用页面版本");
  });
});
