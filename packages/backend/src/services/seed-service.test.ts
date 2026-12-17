import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_CONFIG_VERSION, UserConnectionConfigSchema } from "@knowledge-world/shared";
import { ConfigService } from "./config-service.js";
import { initSeedData, resolveSeedDir, reSeedForLanguage } from "./seed-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "seed-service-test");

describe("seed-service", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  describe("initSeedData", () => {
    it("should return false when map.json already exists", async () => {
      const dataDir = path.join(TEST_DIR, "data");
      const seedDir = path.join(TEST_DIR, "seed");
      const userDir = path.join(dataDir, "default");

      // Create a minimal seed directory
      await fse.ensureDir(seedDir);
      await fse.writeJson(path.join(seedDir, "map.json"), { id: "root", children: [] });

      // Create existing user data
      await fse.ensureDir(userDir);
      await fse.writeJson(path.join(userDir, "map.json"), { id: "root", children: [] });

      const result = await initSeedData("default", dataDir, seedDir);
      assert.equal(result, false);
    });

    it("should copy seed data when map.json does not exist", async () => {
      const dataDir = path.join(TEST_DIR, "data");
      const seedDir = path.join(TEST_DIR, "seed");

      // Create a seed directory with content
      await fse.ensureDir(seedDir);
      await fse.writeJson(path.join(seedDir, "map.json"), {
        _version: 6,
        id: "root",
        label: "知识地图",
        children: [{ id: "math", label: "数学", ref: "nodes/math/node.json" }],
      });
      await fse.ensureDir(path.join(seedDir, "nodes", "math"));
      await fse.writeJson(path.join(seedDir, "nodes", "math", "node.json"), {
        id: "math",
        label: "数学",
        children: [],
        _version: 6,
      });

      const result = await initSeedData("default", dataDir, seedDir);
      assert.equal(result, true);

      // Verify map.json was copied
      const mapJson = await fse.readJson(path.join(dataDir, "default", "map.json"));
      assert.equal(mapJson.id, "root");
      assert.equal(mapJson.children.length, 1);

      // Verify node was copied
      const nodeJson = await fse.readJson(
        path.join(dataDir, "default", "nodes", "math", "node.json"),
      );
      assert.equal(nodeJson.id, "math");
    });

    it("writes clean seed settings readable by ConfigService", async () => {
      const dataDir = path.join(TEST_DIR, "data");
      const seedDir = path.join(TEST_DIR, "seed");

      await fse.ensureDir(seedDir);
      await fse.writeJson(path.join(seedDir, "map.json"), { id: "root", children: [] });

      await initSeedData("default", dataDir, seedDir);

      const config = await new ConfigService(dataDir).readConnections("default");
      assert.deepEqual(config.llms, {});
      assert.equal(config.active_llm, undefined);
      assert.equal(config.privacyPolicyAccepted, true);
      const raw = await fse.readJson(path.join(dataDir, "default", "config.json"));
      assert.equal(UserConnectionConfigSchema.parse(raw)._version, CURRENT_CONFIG_VERSION);
    });

    it("should create _trash.json, _inbox.json, _orphan.json if missing", async () => {
      const dataDir = path.join(TEST_DIR, "data");
      const seedDir = path.join(TEST_DIR, "seed");

      await fse.ensureDir(seedDir);
      await fse.writeJson(path.join(seedDir, "map.json"), { id: "root", children: [] });
      await fse.ensureDir(path.join(seedDir, "nodes"));

      await initSeedData("default", dataDir, seedDir);

      const nodesDir = path.join(dataDir, "default", "nodes");
      const trash = await fse.readJson(path.join(nodesDir, "_trash.json"));
      const inbox = await fse.readJson(path.join(nodesDir, "_inbox.json"));
      const orphan = await fse.readJson(path.join(nodesDir, "_orphan.json"));
      assert.deepEqual(trash, { entries: [] });
      assert.deepEqual(inbox, { entries: [] });
      assert.deepEqual(orphan, { entries: [] });
    });

    it("should not overwrite existing files", async () => {
      const dataDir = path.join(TEST_DIR, "data");
      const seedDir = path.join(TEST_DIR, "seed");
      const userDir = path.join(dataDir, "default");

      // Create seed data
      await fse.ensureDir(seedDir);
      await fse.writeJson(path.join(seedDir, "map.json"), { id: "seed-root", children: [] });

      // Pre-create the user directory with map.json but different content
      // Note: initSeedData skips entirely when map.json exists,
      // but this test also validates the overwrite:false behavior of fse.copy
      await fse.ensureDir(userDir);
      await fse.writeJson(path.join(userDir, "map.json"), { id: "existing-root", children: [] });

      const result = await initSeedData("default", dataDir, seedDir);
      assert.equal(result, false);

      // The existing map.json should be unchanged
      const mapJson = await fse.readJson(path.join(userDir, "map.json"));
      assert.equal(mapJson.id, "existing-root");
    });

    it("should return false when seed directory has no map.json", async () => {
      const dataDir = path.join(TEST_DIR, "data");
      const seedDir = path.join(TEST_DIR, "seed-empty");

      // Create empty seed directory (no map.json)
      await fse.ensureDir(seedDir);

      const result = await initSeedData("default", dataDir, seedDir);
      assert.equal(result, false);
    });

    it("should copy chat sessions from seed data", async () => {
      const dataDir = path.join(TEST_DIR, "data");
      const seedDir = path.join(TEST_DIR, "seed");

      // Create seed with chat sessions
      await fse.ensureDir(seedDir);
      await fse.writeJson(path.join(seedDir, "map.json"), { id: "root", children: [] });
      await fse.ensureDir(path.join(seedDir, "nodes"));
      await fse.ensureDir(path.join(seedDir, "chat-sessions"));
      await fse.writeJson(path.join(seedDir, "chat-sessions", "_index.json"), {
        _version: 2,
        sessions: [{ id: "s_test", title: "Test", message_count: 1 }],
        active_session_id: "s_test",
      });
      await fse.writeJson(path.join(seedDir, "chat-sessions", "s_test.json"), {
        id: "s_test",
        messages: [{ role: "user", content: "hello" }],
      });

      await initSeedData("default", dataDir, seedDir);

      const index = await fse.readJson(
        path.join(dataDir, "default", "chat-sessions", "_index.json"),
      );
      assert.equal(index.sessions.length, 1);
      assert.equal(index.sessions[0].id, "s_test");
    });
  });

  describe("resolveSeedDir", () => {
    /** Run `fn` with SEED_DATA_DIR unset (dev-mode resolution), then restore it. */
    async function withoutSeedEnv<T>(fn: () => Promise<T> | T): Promise<T> {
      const original = process.env.SEED_DATA_DIR;
      try {
        delete process.env.SEED_DATA_DIR;
        return await fn();
      } finally {
        if (original === undefined) {
          delete process.env.SEED_DATA_DIR;
        } else {
          process.env.SEED_DATA_DIR = original;
        }
      }
    }

    /**
     * 布局回归守卫：seed 必须落在 packages/backend/seed/，不能在运行时数据目录
     * data/ 里 —— 后者整目录被 gitignore，"清运行时数据"曾把 tracked 的 seed
     * 一起删掉（379 个文件）。同时确认目录真实存在，防 seed 再次失踪。
     */
    it("dev 模式解析到 packages/backend/seed（不在 data/ 下）且目录真实存在", async () => {
      await withoutSeedEnv(async () => {
        const resolved = resolveSeedDir();
        const normalized = resolved.split(path.sep).join("/");
        assert.ok(resolved !== "", "seed 目录解析结果不得为空（空 = 首启没有种子数据）");
        assert.ok(
          normalized.endsWith("packages/backend/seed"),
          `dev 模式应解析到 packages/backend/seed，实际: ${resolved}`,
        );
        assert.ok(
          !normalized.includes("/packages/backend/data/"),
          `seed 不得再位于运行时数据目录 data/ 下，实际: ${resolved}`,
        );
        assert.equal(await fse.pathExists(path.join(resolved, "map.json")), true);
        assert.equal(await fse.pathExists(path.join(resolved, "zh-CN", "map.json")), true);
      });
    });

    it("should respect SEED_DATA_DIR environment variable", () => {
      const testSeedDir = path.join(TEST_DIR, "custom-seed");
      const original = process.env.SEED_DATA_DIR;
      try {
        process.env.SEED_DATA_DIR = testSeedDir;
        const result = resolveSeedDir();
        assert.equal(result, testSeedDir);
      } finally {
        if (original === undefined) {
          delete process.env.SEED_DATA_DIR;
        } else {
          process.env.SEED_DATA_DIR = original;
        }
      }
    });
  });

  /**
   * Build a multi-language seed directory under TEST_DIR with zh-CN and en-US
   * subdirectories. Each language has its own map.json + nodes/math/node.json
   * with language-specific labels, so re-seed language swap is observable.
   */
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

  describe("reSeedForLanguage", () => {
    it("re-seed should replace seed data with target language when map.json equals initial seed map", async () => {
      const dataDir = path.join(TEST_DIR, "data");
      const seedDir = path.join(TEST_DIR, "seed");
      await buildMultiLangSeed(seedDir);

      // First-run seed: defaults to zh-CN
      await initSeedData("default", dataDir, seedDir, "zh-CN");

      // User map.json should currently be the zh-CN seed map (label 知识地图)
      const beforeMap = await fse.readJson(path.join(dataDir, "default", "map.json"));
      assert.equal(beforeMap.label, "知识地图");

      // Re-seed to en-US
      const result = await reSeedForLanguage("default", dataDir, seedDir, "en-US");
      assert.equal(result.reseeded, true, `expected reseeded:true, got reason: ${result.reason}`);

      // After re-seed, map.json label should be English
      const afterMap = await fse.readJson(path.join(dataDir, "default", "map.json"));
      assert.equal(afterMap.label, "Knowledge Map");
      const afterNode = await fse.readJson(path.join(dataDir, "default", "nodes", "math", "node.json"));
      assert.equal(afterNode.label, "Mathematics");
    });

    it("should NOT re-seed when user has edited the map (hash mismatch)", async () => {
      const dataDir = path.join(TEST_DIR, "data");
      const seedDir = path.join(TEST_DIR, "seed");
      await buildMultiLangSeed(seedDir);

      await initSeedData("default", dataDir, seedDir, "zh-CN");

      // Simulate user editing the map: change a label
      const userMapPath = path.join(dataDir, "default", "map.json");
      const userMap = await fse.readJson(userMapPath);
      userMap.label = "我的自定义地图";
      await fse.writeJson(userMapPath, userMap);

      const result = await reSeedForLanguage("default", dataDir, seedDir, "en-US");
      assert.equal(result.reseeded, false);
      assert.match(result.reason, /modified|edited/i);

      // User's edited map.json must be unchanged
      const stillEdited = await fse.readJson(userMapPath);
      assert.equal(stillEdited.label, "我的自定义地图");
    });

    it("keeps legacy settings readable after re-seeding", async () => {
      const dataDir = path.join(TEST_DIR, "data");
      const seedDir = path.join(TEST_DIR, "seed");
      await buildMultiLangSeed(seedDir);

      await initSeedData("default", dataDir, seedDir, "zh-CN");

      // Write a config.json with a mock LLM config (simulating user setup)
      const configPath = path.join(dataDir, "default", "config.json");
      await fse.writeJson(configPath, {
        _version: 8,
        privacyPolicyAccepted: true,
        language: "en-US",
        llms: { "my-gpt": { protocol: "openai", provider: "openai", model: "gpt-4", api_key: "sk-secret", base_url: "" } },
        active_llm: "my-gpt",
      });

      await reSeedForLanguage("default", dataDir, seedDir, "en-US");

      // config.json must be preserved (LLM keys + language intact)
      const config = await fse.readJson(configPath);
      assert.equal(config._version, 8);
      assert.equal(config.llms?.["my-gpt"]?.api_key, "sk-secret");
      assert.equal(config.active_llm, "my-gpt");
      assert.equal(config.language, "en-US");
      const llm = await new ConfigService(dataDir).getEffectiveLLMConfig("default");
      assert.equal(llm.model, "gpt-4");
      assert.equal(llm.api_key, "sk-secret");
    });

    it("should return reseeded:false when target language seed is missing", async () => {
      const dataDir = path.join(TEST_DIR, "data");
      const seedDir = path.join(TEST_DIR, "seed");
      await buildMultiLangSeed(seedDir); // only zh-CN + en-US, no zh-TW

      await initSeedData("default", dataDir, seedDir, "zh-CN");

      // zh-TW seed directory does not exist — resolveLanguageSeedDir falls back
      // to zh-CN, so target language seed is "missing". We still expect re-seed
      // to be a no-op (refuse to replace because it would silently switch to
      // the fallback language instead of the requested one).
      const result = await reSeedForLanguage("default", dataDir, seedDir, "zh-TW");
      assert.equal(result.reseeded, false);
    });
  });
});
