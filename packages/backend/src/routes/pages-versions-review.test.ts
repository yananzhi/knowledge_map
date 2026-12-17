import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import { pageRoutes, PAGE_VERSIONS_BATCH_CAP } from "./pages.js";
import { MapService } from "../services/map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-pages-versions-review");
const DATA_DIR = path.join(TEST_DIR, "data");

async function writePage(nodeId: string, file: string, content: string): Promise<void> {
  const nodeDir = path.join(DATA_DIR, "default", "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.writeFile(path.join(nodeDir, file), content);
}

describe("Pages versions batch API — reviewer suspicion points", () => {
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

  it("S1-boundary: exactly CAP files is accepted (200)", async () => {
    const files = Array.from({ length: PAGE_VERSIONS_BATCH_CAP }, (_, i) => ({
      nodeId: "node-a",
      file: `f${i}.html`,
    }));
    const res = await app.inject({
      method: "POST",
      url: "/api/pages/default/versions",
      payload: { files },
    });
    assert.equal(res.statusCode, 200);
  });

  it("S2-exception: POST with no payload is 400, not 500", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/pages/default/versions",
    });
    assert.equal(res.statusCode, 400);
  });

  it("S2-exception: null / non-object entries do not crash the batch (200)", async () => {
    await writePage("node-a", "node-a.html", "<h1>A</h1>");
    const res = await app.inject({
      method: "POST",
      url: "/api/pages/default/versions",
      payload: {
        files: [null, 42, "x", { nodeId: "node-a" }, { nodeId: "node-a", file: "node-a.html" }],
      },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { versions: Record<string, string | null> };
    assert.ok(typeof body.versions["node-a/node-a.html"] === "string");
  });

  it("S3-type: uppercase nodeId maps to null without failing the batch", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/pages/default/versions",
      payload: { files: [{ nodeId: "Node-A", file: "node-a.html" }] },
    });
    assert.equal(res.statusCode, 200);
    assert.equal((res.json() as { versions: Record<string, string | null> }).versions["Node-A/node-a.html"], null);
  });

  it("S3-type: double-suffix file (x.html.html) maps to null without failing the batch", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/pages/default/versions",
      payload: { files: [{ nodeId: "node-a", file: "node-a.html.html" }] },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(
      (res.json() as { versions: Record<string, string | null> }).versions["node-a/node-a.html.html"],
      null,
    );
  });
});
