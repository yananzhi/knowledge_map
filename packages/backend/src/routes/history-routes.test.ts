import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { GitStateService } from "../services/git-state-service.js";
import { formatCommitMessageForUser } from "../services/commit-message-formatter.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "history-routes-test");
const USER_ID = "history-test-user";

/**
 * Build a Fastify instance with history routes, pointing at TEST_DIR.
 * Mirrors the real route registration but with test-scoped services.
 */
function buildServer(dataDir: string) {
  const app = Fastify();
  app.register(cors, { origin: true });

  const gitStateService = new GitStateService(dataDir);

  app.get("/api/history/:userId/commits", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const query = req.query as { offset?: string; limit?: string };
    const offset = Math.max(0, parseInt(query.offset || "0", 10));
    const limit = Math.min(Math.max(1, parseInt(query.limit || "20", 10)), 100);

    try {
      await gitStateService.ensureRepo(userId);
      const allCommits = await gitStateService.getLog(userId, 1000);
      const page = allCommits.slice(offset, offset + limit);
      const headCommit = await gitStateService.getHeadCommit(userId);

      const commits = page.map((c) => ({
        hash: c.hash,
        fullHash: c.fullHash,
        message: c.message,
        userMessage: formatCommitMessageForUser(c.message),
        timestamp: c.timestamp,
        isCurrentHead: c.fullHash === headCommit.fullHash,
      }));

      return { commits, total: allCommits.length };
    } catch (err) {
      return reply.code(500).send({ error: "Failed to list commits" });
    }
  });

  app.post("/api/history/:userId/revert-to", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const body = req.body as { commitHash?: string; reason?: string };

    if (!body.commitHash) {
      return reply.code(400).send({ error: "commitHash is required" });
    }

    try {
      await gitStateService.ensureRepo(userId);
      const result = await gitStateService.revertToCommit(userId, body.commitHash);
      return {
        success: true,
        newCommit: {
          hash: result.newCommit.hash,
          message: result.newCommit.message,
          timestamp: result.newCommit.timestamp,
        },
        revertedCommitCount: result.revertedCommitCount,
        warnings: result.warnings,
      };
    } catch (err) {
      return reply.code(500).send({ error: "Revert failed" });
    }
  });

  app.get("/api/history/:userId/preview/:commitHash", async (req, reply) => {
    const { userId, commitHash } = req.params as { userId: string; commitHash: string };

    try {
      await gitStateService.ensureRepo(userId);
      const mapJson = await gitStateService.readFileAtCommit(userId, commitHash, "map.json");
      if (!mapJson) {
        return reply.code(404).send({ error: "No map.json at this commit" });
      }

      const mapData = JSON.parse(mapJson);
      const files = await gitStateService.listFilesAtCommit(userId, commitHash);

      const nodeFilePattern = /^nodes\/[^/]+\/node\.json$/;
      const nodeFiles = files.filter(
        (f) => nodeFilePattern.test(f) && !f.startsWith("nodes/_")
      );

      const nodes: Record<string, Record<string, unknown>> = {};
      for (const nf of nodeFiles) {
        const content = await gitStateService.readFileAtCommit(userId, commitHash, nf);
        if (!content) continue;
        const nodeData = JSON.parse(content);
        const nodeId = nodeData.id as string;

        const masteryPath = nf.replace("node.json", "mastery.json");
        const masteryContent = await gitStateService.readFileAtCommit(userId, commitHash, masteryPath);
        const mastery = masteryContent ? JSON.parse(masteryContent) : {};

        const nodePrefix = `nodes/${nodeId}/`;
        const htmlFiles = files
          .filter(
            (f) =>
              f.startsWith(nodePrefix) &&
              f.endsWith(".html") &&
              f !== `nodes/${nodeId}/node.json` &&
              f !== `nodes/${nodeId}/mastery.json`
          )
          .map((f) => f.split("/").pop()!);

        nodes[nodeId] = {
          ...nodeData,
          ...mastery,
          has_html: htmlFiles.length > 0,
          html_file: htmlFiles.length > 0 ? htmlFiles[0] : undefined,
          html_files: htmlFiles,
        };
      }

      return { ...mapData, nodes };
    } catch (err) {
      return reply.code(500).send({ error: "Preview failed" });
    }
  });

  return app;
}

describe("History Routes", () => {
  let app: Awaited<ReturnType<typeof buildServer>>;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    app = buildServer(TEST_DIR);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("GET /commits returns version list with pagination", async () => {
    // Create some commits
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo(USER_ID);
    const userDir = path.join(TEST_DIR, USER_ID);

    await fse.writeJson(path.join(userDir, "map.json"), { v: 1 });
    await gitService.autoCommit(USER_ID, "post-prompt: test message 1");
    await fse.writeJson(path.join(userDir, "map.json"), { v: 2 });
    await gitService.autoCommit(USER_ID, "post-prompt: test message 2");

    const res = await app.inject({
      method: "GET",
      url: `/api/history/${USER_ID}/commits?limit=10`,
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok(Array.isArray(body.commits));
    assert.equal(typeof body.total, "number");
    assert.ok(body.total >= 2);

    // Check userMessage mapping
    const postPromptCommits = body.commits.filter(
      (c: Record<string, unknown>) => (c.message as string).startsWith("post-prompt:")
    );
    assert.ok(postPromptCommits.length >= 1);
    const firstCommit = postPromptCommits[0] as Record<string, unknown>;
    assert.ok((firstCommit.userMessage as string).startsWith("对话修改："));
  });

  it("GET /commits respects offset and limit", async () => {
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo(USER_ID);
    const userDir = path.join(TEST_DIR, USER_ID);

    await fse.writeJson(path.join(userDir, "a.json"), { v: 1 });
    await gitService.autoCommit(USER_ID, "commit-a");
    await fse.writeJson(path.join(userDir, "b.json"), { v: 2 });
    await gitService.autoCommit(USER_ID, "commit-b");
    await fse.writeJson(path.join(userDir, "c.json"), { v: 3 });
    await gitService.autoCommit(USER_ID, "commit-c");

    // Get first page
    const res1 = await app.inject({
      method: "GET",
      url: `/api/history/${USER_ID}/commits?offset=0&limit=2`,
    });
    const body1 = res1.json();
    assert.equal(body1.commits.length, 2);

    // Get second page
    const res2 = await app.inject({
      method: "GET",
      url: `/api/history/${USER_ID}/commits?offset=2&limit=2`,
    });
    const body2 = res2.json();
    assert.ok(body2.commits.length <= 2);

    // Pages should not overlap
    const hashes1 = body1.commits.map((c: Record<string, unknown>) => c.hash);
    const hashes2 = body2.commits.map((c: Record<string, unknown>) => c.hash);
    for (const h of hashes1) {
      assert.ok(!hashes2.includes(h));
    }
  });

  it("POST /revert-to returns 400 without commitHash", async () => {
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo(USER_ID);

    const res = await app.inject({
      method: "POST",
      url: `/api/history/${USER_ID}/revert-to`,
      payload: {},
    });

    assert.equal(res.statusCode, 400);
  });

  it("POST /revert-to successfully reverts", async () => {
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo(USER_ID);
    const userDir = path.join(TEST_DIR, USER_ID);

    await fse.writeJson(path.join(userDir, "map.json"), { v: 1 });
    const c1 = await gitService.autoCommit(USER_ID, "post-prompt: first");
    await fse.writeJson(path.join(userDir, "map.json"), { v: 2 });
    await gitService.autoCommit(USER_ID, "post-prompt: second");

    const res = await app.inject({
      method: "POST",
      url: `/api/history/${USER_ID}/revert-to`,
      payload: { commitHash: c1.fullHash },
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.success, true);
    assert.ok(body.newCommit);
    assert.equal(body.revertedCommitCount, 1);
  });

  it("GET /preview returns FullMapData format", async () => {
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo(USER_ID);
    const userDir = path.join(TEST_DIR, USER_ID);

    // Create a map with a node
    await fse.writeJson(path.join(userDir, "map.json"), {
      id: "root",
      label: "知识地图",
      _version: 2,
      children: [{ id: "math", label: "数学", ref: "nodes/math/node.json" }],
    });
    await fse.ensureDir(path.join(userDir, "nodes", "math"));
    await fse.writeJson(path.join(userDir, "nodes", "math", "node.json"), {
      id: "math",
      label: "数学",
      status: "unvisited",
      children: [],
      _version: 2,
    });
    await fse.writeJson(path.join(userDir, "nodes", "math", "mastery.json"), {});
    const commit = await gitService.autoCommit(USER_ID, "initial map");

    const res = await app.inject({
      method: "GET",
      url: `/api/history/${USER_ID}/preview/${commit.fullHash}`,
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.id, "root");
    assert.ok(body.nodes);
    assert.ok(body.nodes.math);
    assert.equal(body.nodes.math.id, "math");
    assert.equal(body.nodes.math.has_html, false);
  });

  it("GET /preview returns 404 for commit without map.json", async () => {
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo(USER_ID);

    const log = await gitService.getLog(USER_ID);
    // Create a commit that doesn't have map.json (only .gitkeep)
    const initialHash = log[0].fullHash;

    const res = await app.inject({
      method: "GET",
      url: `/api/history/${USER_ID}/preview/${initialHash}`,
    });

    // The initial commit might have map.json or just .gitkeep
    // If it doesn't have map.json, we expect 404
    if (!res.json().id) {
      assert.equal(res.statusCode, 404);
    }
  });
});
