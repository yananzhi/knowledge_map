import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { z } from "zod";
import { initSeedData, reSeedForLanguage, resolveSeedDir } from "../services/seed-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-reseed-routes");
const USER_ID = "default";

/**
 * Build a Fastify instance with the reseed route inlined (same logic as
 * config.ts). Uses a test-scoped dataDir + seedDir so the real data/ and
 * resolveSeedDir() are not touched.
 *
 * The route logic here mirrors config.ts POST /api/config/:userId/reseed.
 * resolveSeedDir() is stubbed via SEED_DATA_DIR env var pointing at our test
 * seed directory, so the route's resolveSeedDir() call resolves correctly.
 */
function buildServer(dataDir: string, seedDir: string) {
  const app = Fastify();
  app.register(cors, { origin: true });

  // resolveSeedDir() reads SEED_DATA_DIR first; set it so the route resolves
  // to our test seed directory.
  process.env.SEED_DATA_DIR = seedDir;

  app.post("/api/config/:userId/reseed", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const body = req.body as { language?: string };

    const langSchema = z.enum(["zh-CN", "zh-TW", "en-US"]);
    const parsed = langSchema.safeParse(body?.language);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid language", details: parsed.error.issues });
    }

    const resolvedSeedDir = resolveSeedDir();
    if (!resolvedSeedDir) {
      return reply.code(409).send({ error: "Seed data not available" });
    }

    try {
      const result = await reSeedForLanguage(userId, dataDir, resolvedSeedDir, parsed.data);
      return { ok: true, reseeded: result.reseeded, reason: result.reason };
    } catch (err) {
      return reply.code(500).send({ error: err instanceof Error ? err.message : "Re-seed failed" });
    }
  });

  return app;
}

async function buildMultiLangSeed(seedDir: string): Promise<void> {
  for (const lang of ["zh-CN", "en-US"] as const) {
    const langDir = path.join(seedDir, lang);
    const isZh = lang === "zh-CN";
    await fse.ensureDir(path.join(langDir, "nodes", "math"));
    await fse.writeJson(path.join(langDir, "map.json"), {
      _version: 8,
      id: "root",
      label: isZh ? "知识地图" : "Knowledge Map",
      children: [{ id: "math", label: isZh ? "数学" : "Mathematics", ref: "nodes/math/node.json" }],
    });
    await fse.writeJson(path.join(langDir, "nodes", "math", "node.json"), {
      id: "math",
      label: isZh ? "数学" : "Mathematics",
      children: [],
      _version: 8,
    });
  }
}

describe("POST /api/config/:userId/reseed", () => {
  let app: ReturnType<typeof Fastify>;
  const dataDir = path.join(TEST_DIR, "data");
  const seedDir = path.join(TEST_DIR, "seed");
  const prevSeedEnv = process.env.SEED_DATA_DIR;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    await buildMultiLangSeed(seedDir);
    app = buildServer(dataDir, seedDir);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
    if (prevSeedEnv === undefined) {
      delete process.env.SEED_DATA_DIR;
    } else {
      process.env.SEED_DATA_DIR = prevSeedEnv;
    }
  });

  it("re-seeds to en-US when user map is unedited", async () => {
    // First-run seed with zh-CN
    await initSeedData(USER_ID, dataDir, seedDir, "zh-CN");

    const res = await app.inject({
      method: "POST",
      url: `/api/config/${USER_ID}/reseed`,
      payload: { language: "en-US" },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.ok, true);
    assert.equal(body.reseeded, true, `expected reseeded:true, reason: ${body.reason}`);

    // User map should now be the English seed map
    const map = await fse.readJson(path.join(dataDir, USER_ID, "map.json"));
    assert.equal(map.label, "Knowledge Map");
  });

  it("refuses re-seed (reseeded:false) when user has edited the map", async () => {
    await initSeedData(USER_ID, dataDir, seedDir, "zh-CN");

    // Simulate user editing the map
    const userMapPath = path.join(dataDir, USER_ID, "map.json");
    const userMap = await fse.readJson(userMapPath);
    userMap.label = "我的自定义地图";
    await fse.writeJson(userMapPath, userMap);

    const res = await app.inject({
      method: "POST",
      url: `/api/config/${USER_ID}/reseed`,
      payload: { language: "en-US" },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.reseeded, false);
    assert.match(body.reason, /modified|edited/i);

    // User's edited map unchanged
    const stillEdited = await fse.readJson(userMapPath);
    assert.equal(stillEdited.label, "我的自定义地图");
  });

  it("returns 400 for invalid language", async () => {
    await initSeedData(USER_ID, dataDir, seedDir, "zh-CN");

    const res = await app.inject({
      method: "POST",
      url: `/api/config/${USER_ID}/reseed`,
      payload: { language: "fr-FR" },
    });
    assert.equal(res.statusCode, 400);
  });
});
