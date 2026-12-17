import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import { pageRoutes } from "./pages.js";
import { MapService } from "../services/map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-pages-versions");
const DATA_DIR = path.join(TEST_DIR, "data");

async function writePage(nodeId: string, file: string, content: string): Promise<void> {
  const nodeDir = path.join(DATA_DIR, "default", "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.writeFile(path.join(nodeDir, file), content);
}

describe("Pages versions batch API (Scheme C)", () => {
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

  it("returns versions for existing files", async () => {
    await writePage("node-a", "node-a.html", "<h1>A</h1>");
    await writePage("node-b", "node-b.html", "<h1>B</h1>");

    const res = await app.inject({
      method: "POST",
      url: "/api/pages/default/versions",
      payload: { files: [{ nodeId: "node-a", file: "node-a.html" }, { nodeId: "node-b", file: "node-b.html" }] },
    });

    assert.equal(res.statusCode, 200);
    const body = res.json() as { versions: Record<string, string | null> };
    assert.ok(typeof body.versions["node-a/node-a.html"] === "string");
    assert.ok(typeof body.versions["node-b/node-b.html"] === "string");
  });

  it("missing file maps to null (deleted signals refresh)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/pages/default/versions",
      payload: { files: [{ nodeId: "ghost", file: "ghost.html" }] },
    });

    assert.equal(res.statusCode, 200);
    assert.equal((res.json() as { versions: Record<string, string | null> }).versions["ghost/ghost.html"], null);
  });

  it("empty files array returns empty versions", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/pages/default/versions",
      payload: { files: [] },
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual((res.json() as { versions: Record<string, string | null> }).versions, {});
  });

  it("rejects more than 100 files with 400", async () => {
    const files = Array.from({ length: 101 }, (_, i) => ({ nodeId: "node-a", file: `f${i}.html` }));
    const res = await app.inject({
      method: "POST",
      url: "/api/pages/default/versions",
      payload: { files },
    });

    assert.equal(res.statusCode, 400);
  });

  it("rejects invalid userId with 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/pages/bad%20user/versions",
      payload: { files: [] },
    });

    assert.equal(res.statusCode, 400);
  });

  it("path traversal file maps to null without failing the batch", async () => {
    await writePage("node-a", "node-a.html", "<h1>A</h1>");
    const res = await app.inject({
      method: "POST",
      url: "/api/pages/default/versions",
      payload: {
        files: [{ nodeId: "node-a", file: "../../etc/passwd" }, { nodeId: "node-a", file: "node-a.html" }],
      },
    });

    assert.equal(res.statusCode, 200);
    const body = res.json() as { versions: Record<string, string | null> };
    assert.equal(body.versions["node-a/../../etc/passwd"], null);
    assert.ok(typeof body.versions["node-a/node-a.html"] === "string");
  });

  it("supports viz subdirectory files", async () => {
    const vizDir = path.join(DATA_DIR, "default", "nodes", "node-a", "viz");
    await fse.ensureDir(vizDir);
    await fse.writeFile(path.join(vizDir, "demo.html"), "<h1>viz</h1>");

    const res = await app.inject({
      method: "POST",
      url: "/api/pages/default/versions",
      payload: { files: [{ nodeId: "node-a", file: "viz/demo.html" }] },
    });

    assert.equal(res.statusCode, 200);
    assert.ok(typeof (res.json() as { versions: Record<string, string | null> }).versions["node-a/viz/demo.html"] === "string");
  });

  it("rewriting A changes only A's version (core regression: B must not dirty)", async () => {
    await writePage("node-a", "node-a.html", "<h1>A1</h1>");
    await writePage("node-b", "node-b.html", "<h1>B1</h1>");
    const payload = { files: [{ nodeId: "node-a", file: "node-a.html" }, { nodeId: "node-b", file: "node-b.html" }] };

    const before = (await app.inject({ method: "POST", url: "/api/pages/default/versions", payload })).json() as {
      versions: Record<string, string | null>;
    };
    // Ensure mtime advances (filesystems with coarse granularity).
    await new Promise((r) => setTimeout(r, 20));
    await writePage("node-a", "node-a.html", "<h1>A2-longer-content</h1>");

    const after = (await app.inject({ method: "POST", url: "/api/pages/default/versions", payload })).json() as {
      versions: Record<string, string | null>;
    };
    assert.notEqual(after.versions["node-a/node-a.html"], before.versions["node-a/node-a.html"]);
    assert.equal(after.versions["node-b/node-b.html"], before.versions["node-b/node-b.html"]);
  });

  it("rejects non-array files with 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/pages/default/versions",
      payload: { files: "nope" },
    });

    assert.equal(res.statusCode, 400);
  });
});
