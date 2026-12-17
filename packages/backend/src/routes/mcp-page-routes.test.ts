import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createHash } from "node:crypto";
import Fastify from "fastify";
import fse from "fs-extra";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "../services/map-service.js";
import { mcpPageRoutes } from "./mcp-page-routes.js";

const TEST_DIR = path.join(process.cwd(), "data-test-mcp-page-routes");
const USER_ID = "mcp-page-user";
const TOKEN = "mcp-page-test-token";

describe("MCP page routes", () => {
  let app: Fastify.FastifyInstance;
  let mapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    await mapService.initUser(USER_ID, [{ id: "math", label: "数学" }]);
    await mapService.addNode(USER_ID, "math", { id: "math-fraction", label: "分数" });

    app = Fastify();
    app.decorate("mapService", mapService);
    await app.register(mcpPageRoutes, { token: TOKEN });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("requires the MCP token", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/api/mcp/v1/nodes/${USER_ID}/math-fraction/pages/math-fraction.html`,
    });
    assert.equal(response.statusCode, 401);
    assert.equal(response.json().code, "MCP_UNAUTHORIZED");
  });

  it("writes and reads a page with revision and sha256 guards", async () => {
    const first = "<html><body>one</body></html>";
    const firstWrite = await writePage(app, first, { confirm: false });
    assert.equal(firstWrite.statusCode, 200, firstWrite.body);
    assert.equal(firstWrite.json().revision, 1);

    const read = await app.inject({
      method: "GET",
      url: `/api/mcp/v1/nodes/${USER_ID}/math-fraction/pages/math-fraction.html`,
      headers: { "x-kw-mcp-token": TOKEN },
    });
    assert.equal(read.statusCode, 200, read.body);
    const readBody = read.json() as { content: string; sha256: string; revision: number };
    assert.equal(readBody.content, first);
    assert.equal(readBody.sha256, sha256(first));
    assert.equal(readBody.revision, 1);

    const noConfirm = await writePage(app, "<html><body>blocked</body></html>", {
      expected_revision: 1,
      expected_sha256: readBody.sha256,
      confirm: false,
    });
    assert.equal(noConfirm.statusCode, 409);
    assert.equal(noConfirm.json().code, "CONFIRM_REQUIRED");

    await mapService.addHtmlFile(USER_ID, "math-fraction", "math-fraction.html", "<html><body>two</body></html>");
    mapService.bumpRevision(USER_ID);

    const staleRevision = await writePage(app, "<html><body>three</body></html>", {
      expected_revision: 1,
      expected_sha256: readBody.sha256,
      confirm: true,
    });
    assert.equal(staleRevision.statusCode, 409);
    assert.equal(staleRevision.json().code, "REVISION_CONFLICT");

    const staleHash = await writePage(app, "<html><body>three</body></html>", {
      expected_revision: 2,
      expected_sha256: readBody.sha256,
      confirm: true,
    });
    assert.equal(staleHash.statusCode, 409);
    assert.equal(staleHash.json().code, "PAGE_HASH_MISMATCH");

    const latest = "<html><body>three</body></html>";
    const latestWrite = await writePage(app, latest, {
      expected_revision: 2,
      expected_sha256: sha256("<html><body>two</body></html>"),
      confirm: true,
    });
    assert.equal(latestWrite.statusCode, 200, latestWrite.body);
    assert.equal(latestWrite.json().sha256, sha256(latest));
    assert.equal(latestWrite.json().revision, 3);
  });

  it("rejects unsafe filenames and soft-link nodes", async () => {
    const invalid = await writePage(app, "<html></html>", { filename: "../config.json" });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().code, "INVALID_PAGE_FILENAME");

    await mapService.addLinkNode(USER_ID, "math", {
      id: "math-fraction-link",
      label: "分数链接",
      link_target: "math-fraction",
    });
    const linked = await app.inject({
      method: "PUT",
      url: `/api/mcp/v1/nodes/${USER_ID}/math-fraction-link/pages/math-fraction-link.html`,
      headers: { "x-kw-mcp-token": TOKEN },
      payload: { content: "<html></html>" },
    });
    assert.equal(linked.statusCode, 409);
    assert.equal(linked.json().code, "LINK_NODE");
  });
});

async function writePage(
  app: Fastify.FastifyInstance,
  content: string,
  overrides: Record<string, unknown> = {},
): Promise<{ statusCode: number; body: string; json: () => Record<string, unknown> }> {
  const filename = typeof overrides.filename === "string" ? overrides.filename : "math-fraction.html";
  const payload = { content, ...overrides };
  const response = await app.inject({
    method: "PUT",
    url: `/api/mcp/v1/nodes/${USER_ID}/math-fraction/pages/${encodeURIComponent(filename)}`,
    headers: { "x-kw-mcp-token": TOKEN },
    payload,
  });
  return { statusCode: response.statusCode, body: response.body, json: () => response.json() as Record<string, unknown> };
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}
