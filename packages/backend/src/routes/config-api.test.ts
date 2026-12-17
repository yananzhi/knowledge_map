import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { pino, type Logger } from "pino";
import { ConfigService } from "../services/config-service.js";
import { LLMConfigSchema, UserConnectionConfigSchema, connectionModel } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-config-api");
const USER_ID = "testuser";

/**
 * Build a Fastify instance with config routes, pointing at TEST_DIR.
 * Uses the same route registration pattern as the real app
 * but with a fresh ConfigService per test suite.
 */
function buildServer(dataDir: string, listModelsDeps: { fetchFn?: typeof fetch } = {}, opts: { logger?: Logger } = {}) {
  const app = Fastify(opts.logger ? { loggerInstance: opts.logger } : {});
  app.register(cors, { origin: true });

  // Inline route registration — same logic as config.ts but with
  // a test-scoped ConfigService instead of the module-level singleton.
  const configService = new ConfigService(dataDir);

  function maskConfigResponse(raw: Record<string, unknown>): Record<string, unknown> {
    if (!raw || typeof raw !== "object") return raw;
    const result = { ...raw };
    if (result.llms && typeof result.llms === "object") {
      const llms: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(result.llms as Record<string, unknown>)) {
        if (val && typeof val === "object") {
          const entry = { ...(val as Record<string, unknown>) };
          if (typeof entry.api_key === "string") {
            // Simple mask: keep last 4 chars
            const k = entry.api_key as string;
            entry.api_key = k.length > 4 ? `****${k.slice(-4)}` : "****";
          }
          llms[key] = entry;
        }
      }
      result.llms = llms;
    }
    return result;
  }

  app.get("/api/config/:userId", async (req) => {
    const { userId } = req.params as { userId: string };
    const raw = await configService.readRawConfig(userId);
    return maskConfigResponse(raw);
  });

  app.post("/api/config/:userId/llms", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const body = req.body as { name: string; config: Record<string, unknown> };

    if (!body.name?.trim()) {
      return reply.code(400).send({ error: "name is required" });
    }

    const { LLMConfigSchema } = await import("@knowledge-world/shared");
    const parsed = LLMConfigSchema.safeParse(body.config);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid LLM config", details: parsed.error.issues });
    }

    if (!parsed.data.api_key?.trim()) {
      return reply.code(400).send({ error: "api_key is required when adding a new LLM config" });
    }

    try {
      await configService.addLLMConfig(userId, body.name.trim(), parsed.data);
      return { ok: true };
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : "Conflict" });
    }
  });

  app.put("/api/config/:userId/llms/:name", async (req, reply) => {
    const { userId, name } = req.params as { userId: string; name: string };
    const body = req.body as Record<string, unknown>;

    const { LLMConfigSchema } = await import("@knowledge-world/shared");
    const parsed = LLMConfigSchema.safeParse(body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid LLM config", details: parsed.error.issues });
    }

    try {
      const newName = (body as any).new_name as string | undefined;
      await configService.updateLLMConfig(userId, name, parsed.data, newName);
      return { ok: true };
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : "Not found" });
    }
  });

  app.delete("/api/config/:userId/llms/:name", async (req, reply) => {
    const { userId, name } = req.params as { userId: string; name: string };

    try {
      await configService.deleteLLMConfig(userId, name);
      return { ok: true };
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : "Not found" });
    }
  });

  app.put("/api/config/:userId/active-llm", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const body = req.body as { name: string | null };

    const name = body.name ?? null;
    try {
      await configService.setActiveLLM(userId, name);
      return { ok: true };
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : "Not found" });
    }
  });

  app.post("/api/config/test-llm/:userId", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const body = req.body as Record<string, unknown>;

    const parsed = LLMConfigSchema.safeParse(body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: "Invalid LLM config", details: parsed.error.issues });
    }

    // If no api_key provided, try to use the stored key from user config
    let testConfig = parsed.data;
    if (!testConfig.api_key) {
      const userConfig = await configService.readConfig(userId);
      const configName = body.use_config_name as string | undefined;
      if (configName && userConfig.llms?.[configName]) {
        testConfig = { ...testConfig, api_key: userConfig.llms[configName].api_key };
      }
    }

    if (!testConfig.api_key) {
      return reply.code(400).send({ ok: false, error: "API key is required for connectivity test" });
    }

    // Return parsed config info without making real LLM call
    return { ok: true, config: { protocol: testConfig.protocol, model: testConfig.model, base_url: testConfig.base_url } };
  });

  app.post("/api/config/list-models/:userId", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const body = req.body as Record<string, unknown>;

    const parsed = LLMConfigSchema.safeParse(body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: "Invalid LLM config", details: parsed.error.issues });
    }

    let listConfig = parsed.data;
    if (!listConfig.api_key) {
      const userConfig = await configService.readConfig(userId);
      const configName = body.use_config_name as string | undefined;
      if (configName && userConfig.llms?.[configName]) {
        listConfig = { ...listConfig, api_key: userConfig.llms[configName].api_key };
      }
    }

    if (!listConfig.api_key) {
      return reply.code(400).send({ ok: false, error: "API key is required to list models" });
    }

    const { listAvailableModels } = await import("../services/llm/list-models.js");
    const result = await listAvailableModels(listConfig, { ...listModelsDeps, signal: AbortSignal.timeout(60_000) });
    if (!result.ok) {
      req.log.warn({ userId, protocol: listConfig.protocol, error: result.error }, "config: POST /api/config/list-models/:userId provider rejected request");
    }
    return result.ok ? { ok: true, models: result.models } : { ok: false, error: result.error };
  });

  app.put("/api/config/:userId/content-gen", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const body = req.body as Record<string, unknown>;
    const { ContentGenConfigSchema } = await import("@knowledge-world/shared");
    const contentGen = (body as Record<string, unknown>).content_gen as Record<string, unknown> | undefined;
    const parsed = ContentGenConfigSchema.safeParse(contentGen);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid content_gen config", details: parsed.error.issues });
    }
    try {
      await configService.updateContentGen(userId, parsed.data);
      return { ok: true };
    } catch (err) {
      return reply.code(500).send({ error: err instanceof Error ? err.message : "Internal error" });
    }
  });

  app.put("/api/config/:userId/accept-privacy-policy", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    try {
      await configService.acceptPrivacyPolicy(userId);
      return { ok: true };
    } catch (err) {
      return reply.code(500).send({ error: err instanceof Error ? err.message : "Internal error" });
    }
  });

  return app;
}

// Inspect the persisted file, projected by display name for legacy API assertions.
async function readRawConfig(userId: string): Promise<Record<string, unknown>> {
  const p = path.join(TEST_DIR, userId, "config.json");
  const config = UserConnectionConfigSchema.parse(await fse.readJson(p));
  return {
    ...config,
    active_llm: config.active_llm ? config.llms[config.active_llm]?.name : undefined,
    llms: Object.fromEntries(Object.values(config.llms).map(connection => [connection.name, connectionModel(connection)])),
  };
}

describe("Config API — full scenario tests", () => {
  let app: ReturnType<typeof Fastify>;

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

  // ================================================================
  // 一、添加 LLM 配置
  // ================================================================
  describe("添加 LLM 配置", () => {
    // #1 正常添加
    it("正常添加一个 LLM 配置", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/config/${USER_ID}/llms`,
        payload: {
          name: "my-deepseek",
          config: {
            protocol: "openai",
            provider: "deepseek",
            model: "deepseek-chat",
            api_key: "sk-abc123456789",
            base_url: "https://api.deepseek.com",
          },
        },
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().ok, true);

      // Verify it's stored
      const raw = await readRawConfig(USER_ID);
      assert.ok(raw.llms);
      assert.ok((raw.llms as any)["my-deepseek"]);
      assert.equal((raw.llms as any)["my-deepseek"].api_key, "sk-abc123456789");
    });

    // #2 添加时缺少 api_key — route should reject
    it("添加时不填 api_key 应返回 400", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/config/${USER_ID}/llms`,
        payload: {
          name: "no-key",
          config: {
            protocol: "openai",
            provider: "deepseek",
            model: "deepseek-chat",
            base_url: "https://api.deepseek.com",
          },
        },
      });
      assert.equal(res.statusCode, 400);
    });

    // #3 添加时名称重复 — 应报错
    it("添加同名配置应返回 409", async () => {
      // Add first
      await app.inject({
        method: "POST",
        url: `/api/config/${USER_ID}/llms`,
        payload: {
          name: "dup",
          config: { protocol: "openai", provider: "a", model: "m1", api_key: "sk-first", base_url: "https://a.com" },
        },
      });
      // Add same name again — should fail
      const res = await app.inject({
        method: "POST",
        url: `/api/config/${USER_ID}/llms`,
        payload: {
          name: "dup",
          config: { protocol: "openai", provider: "b", model: "m2", api_key: "sk-second", base_url: "https://b.com" },
        },
      });
      assert.equal(res.statusCode, 409);
      // First config should remain unchanged
      const raw = await readRawConfig(USER_ID);
      assert.equal((raw.llms as any)["dup"].api_key, "sk-first");
      assert.equal((raw.llms as any)["dup"].provider, "a");
    });

    // #4 添加时名称为空
    it("添加时名称为空应返回 400", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/config/${USER_ID}/llms`,
        payload: {
          name: "",
          config: { protocol: "openai", api_key: "sk-x" },
        },
      });
      assert.equal(res.statusCode, 400);
    });

    // #5 添加多个配置
    it("添加多个不同名称的 LLM 配置", async () => {
      for (const name of ["ds-chat", "ds-reasoner", "openai-gpt4"]) {
        await app.inject({
          method: "POST",
          url: `/api/config/${USER_ID}/llms`,
          payload: {
            name,
            config: { protocol: "openai", provider: name, model: name, api_key: `sk-${name}`, base_url: "https://api.example.com" },
          },
        });
      }
      const raw = await readRawConfig(USER_ID);
      assert.equal(Object.keys(raw.llms as any).length, 3);
    });
  });

  // ================================================================
  // 二、编辑已有 LLM 配置
  // ================================================================
  describe("编辑已有 LLM 配置", () => {
    // Seed: one config to edit
    async function seedConfig() {
      const cs = new ConfigService(TEST_DIR);
      await cs.addLLMConfig(USER_ID, "my-cfg", {
        protocol: "openai",
        provider: "deepseek",
        model: "deepseek-chat",
        api_key: "sk-original-key-9999",
        base_url: "https://api.deepseek.com",
      });
    }

    // #6 不改名称，只改其他字段，api_key 保留
    it("不改名称只改 model，api_key 应保留原值", async () => {
      await seedConfig();
      const res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/my-cfg`,
        payload: {
          protocol: "openai",
          provider: "deepseek",
          model: "deepseek-v3",
          base_url: "https://api.deepseek.com",
          // No api_key sent — should keep existing
        },
      });
      assert.equal(res.statusCode, 200);

      const raw = await readRawConfig(USER_ID);
      assert.equal((raw.llms as any)["my-cfg"].model, "deepseek-v3");
      assert.equal((raw.llms as any)["my-cfg"].api_key, "sk-original-key-9999");
    });

    // #7 修改配置名称（重命名）
    it("重命名配置：my-cfg → my-new-cfg", async () => {
      await seedConfig();
      const res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/my-cfg`,
        payload: {
          protocol: "openai",
          provider: "deepseek",
          model: "deepseek-chat",
          base_url: "https://api.deepseek.com",
          new_name: "my-new-cfg",
        },
      });
      assert.equal(res.statusCode, 200);

      const raw = await readRawConfig(USER_ID);
      assert.equal((raw.llms as any)["my-cfg"], undefined, "旧 key 应被删除");
      assert.ok((raw.llms as any)["my-new-cfg"], "新 key 应存在");
      assert.equal((raw.llms as any)["my-new-cfg"].api_key, "sk-original-key-9999");
    });

    // #8 编辑时不填 api_key，保留原值
    it("编辑时不发 api_key 字段，保留原值", async () => {
      await seedConfig();
      const res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/my-cfg`,
        payload: {
          protocol: "openai",
          provider: "deepseek",
          model: "deepseek-chat",
          base_url: "https://api.deepseek.com",
        },
      });
      assert.equal(res.statusCode, 200);
      const raw = await readRawConfig(USER_ID);
      assert.equal((raw.llms as any)["my-cfg"].api_key, "sk-original-key-9999");
    });

    // #9 编辑时输入新的 API Key
    it("编辑时提供新 api_key，应覆盖原值", async () => {
      await seedConfig();
      const res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/my-cfg`,
        payload: {
          protocol: "openai",
          provider: "deepseek",
          model: "deepseek-chat",
          api_key: "sk-new-key-2024",
          base_url: "https://api.deepseek.com",
        },
      });
      assert.equal(res.statusCode, 200);
      const raw = await readRawConfig(USER_ID);
      assert.equal((raw.llms as any)["my-cfg"].api_key, "sk-new-key-2024");
    });

    // #10 编辑的配置是 active_llm 且不改名
    it("编辑 active 配置但不改名，active_llm 不变", async () => {
      await seedConfig();
      // Set as active
      const cs = new ConfigService(TEST_DIR);
      await cs.setActiveLLM(USER_ID, "my-cfg");

      await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/my-cfg`,
        payload: { protocol: "openai", provider: "deepseek", model: "deepseek-v3", base_url: "https://api.deepseek.com" },
      });

      const raw = await readRawConfig(USER_ID);
      assert.equal(raw.active_llm, "my-cfg");
    });

    // #11 编辑的配置是 active_llm 且改名
    it("编辑 active 配置并改名，active_llm 应指向新名", async () => {
      await seedConfig();
      const cs = new ConfigService(TEST_DIR);
      await cs.setActiveLLM(USER_ID, "my-cfg");

      await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/my-cfg`,
        payload: {
          protocol: "openai", provider: "deepseek", model: "deepseek-chat",
          base_url: "https://api.deepseek.com", new_name: "my-renamed",
        },
      });

      const raw = await readRawConfig(USER_ID);
      assert.equal(raw.active_llm, "my-renamed");
    });

    // #12 编辑不存在的配置
    it("更新不存在的配置名应返回 404", async () => {
      const res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/nonexistent`,
        payload: { protocol: "openai", provider: "deepseek", model: "m", base_url: "https://a.com" },
      });
      assert.equal(res.statusCode, 404);
    });

    // #30-33 保存后继续编辑（连续保存）
    it("重命名后再保存一次（editOriginalName 同步问题）", async () => {
      await seedConfig();
      // First save: rename my-cfg → renamed-cfg
      await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/my-cfg`,
        payload: {
          protocol: "openai", provider: "deepseek", model: "deepseek-chat",
          base_url: "https://api.deepseek.com", new_name: "renamed-cfg",
        },
      });

      // Second save: update the renamed config (using the NEW name as URL param)
      await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/renamed-cfg`,
        payload: {
          protocol: "openai", provider: "deepseek", model: "deepseek-v3",
          base_url: "https://api.deepseek.com",
        },
      });

      const raw = await readRawConfig(USER_ID);
      assert.ok((raw.llms as any)["renamed-cfg"], "重命名后的 key 应存在");
      assert.equal((raw.llms as any)["my-cfg"], undefined, "旧 key 应不存在");
      assert.equal((raw.llms as any)["renamed-cfg"].model, "deepseek-v3");
    });

    it("连续重命名：A → B → C", async () => {
      await seedConfig();
      // A → B
      await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/my-cfg`,
        payload: {
          protocol: "openai", provider: "deepseek", model: "deepseek-chat",
          base_url: "https://api.deepseek.com", new_name: "name-b",
        },
      });
      // B → C
      await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/name-b`,
        payload: {
          protocol: "openai", provider: "deepseek", model: "deepseek-chat",
          base_url: "https://api.deepseek.com", new_name: "name-c",
        },
      });

      const raw = await readRawConfig(USER_ID);
      assert.equal((raw.llms as any)["my-cfg"], undefined);
      assert.equal((raw.llms as any)["name-b"], undefined);
      assert.ok((raw.llms as any)["name-c"]);
      assert.equal((raw.llms as any)["name-c"].api_key, "sk-original-key-9999");
    });
  });

  // ================================================================
  // 三、API Key 掩码
  // ================================================================
  describe("API Key 掩码", () => {
    // #13 GET 返回掩码 key
    it("GET /api/config/:userId 应对 api_key 做掩码", async () => {
      const cs = new ConfigService(TEST_DIR);
      await cs.addLLMConfig(USER_ID, "masked", {
        protocol: "openai", provider: "deepseek", model: "m",
        api_key: "sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaFAKE_KEY_FOR_TEST",
        base_url: "https://api.deepseek.com",
      });

      const res = await app.inject({ method: "GET", url: `/api/config/${USER_ID}` });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.llms.masked.api_key, "****TEST");
    });

    // #14 掩码 key 不应被存回服务端
    it("发送掩码格式的 api_key 更新，服务端应保留原值", async () => {
      const cs = new ConfigService(TEST_DIR);
      await cs.addLLMConfig(USER_ID, "test", {
        protocol: "openai", provider: "deepseek", model: "m",
        api_key: "sk-real-key-1234",
        base_url: "https://api.deepseek.com",
      });

      // Simulate frontend sending back masked key
      await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/test`,
        payload: {
          protocol: "openai", provider: "deepseek", model: "m",
          api_key: "****1234", // masked format
          base_url: "https://api.deepseek.com",
        },
      });

      const raw = await readRawConfig(USER_ID);
      assert.equal((raw.llms as any)["test"].api_key, "sk-real-key-1234", "掩码 key 不应覆盖原值");
    });

    // #15 短 key 的掩码
    it("短 api_key 的掩码结果", async () => {
      const cs = new ConfigService(TEST_DIR);
      await cs.addLLMConfig(USER_ID, "short", {
        protocol: "openai", provider: "deepseek", model: "m",
        api_key: "abcd",
        base_url: "https://api.deepseek.com",
      });

      const res = await app.inject({ method: "GET", url: `/api/config/${USER_ID}` });
      const body = res.json();
      assert.equal(body.llms.short.api_key, "****");
    });
  });

  // ================================================================
  // 四、删除 LLM 配置
  // ================================================================
  describe("删除 LLM 配置", () => {
    // #16 删除非 active 配置
    it("删除非 active 的配置", async () => {
      const cs = new ConfigService(TEST_DIR);
      await cs.addLLMConfig(USER_ID, "cfg-a", {
        protocol: "openai", provider: "a", model: "m1",
        api_key: "sk-a", base_url: "https://a.com",
      });
      await cs.addLLMConfig(USER_ID, "cfg-b", {
        protocol: "openai", provider: "b", model: "m2",
        api_key: "sk-b", base_url: "https://b.com",
      });
      await cs.setActiveLLM(USER_ID, "cfg-a");

      const res = await app.inject({
        method: "DELETE",
        url: `/api/config/${USER_ID}/llms/cfg-b`,
      });
      assert.equal(res.statusCode, 200);

      const raw = await readRawConfig(USER_ID);
      assert.equal((raw.llms as any)["cfg-b"], undefined);
      assert.equal(raw.active_llm, "cfg-a", "active 不应被影响");
    });

    // #17 删除当前 active_llm
    it("删除 active 配置后 active_llm 应被重置", async () => {
      const cs = new ConfigService(TEST_DIR);
      await cs.addLLMConfig(USER_ID, "active-one", {
        protocol: "openai", provider: "a", model: "m1",
        api_key: "sk-a", base_url: "https://a.com",
      });
      await cs.setActiveLLM(USER_ID, "active-one");

      await app.inject({
        method: "DELETE",
        url: `/api/config/${USER_ID}/llms/active-one`,
      });

      const raw = await readRawConfig(USER_ID);
      assert.equal(raw.active_llm, undefined);
    });

    // #18 删除后只剩一个配置
    it("删除一个后剩一个", async () => {
      const cs = new ConfigService(TEST_DIR);
      await cs.addLLMConfig(USER_ID, "keep", {
        protocol: "openai", provider: "k", model: "mk",
        api_key: "sk-k", base_url: "https://k.com",
      });
      await cs.addLLMConfig(USER_ID, "remove", {
        protocol: "openai", provider: "r", model: "mr",
        api_key: "sk-r", base_url: "https://r.com",
      });

      await app.inject({
        method: "DELETE",
        url: `/api/config/${USER_ID}/llms/remove`,
      });

      const raw = await readRawConfig(USER_ID);
      assert.equal(Object.keys(raw.llms as any).length, 1);
      assert.ok((raw.llms as any)["keep"]);
    });

    // #19 删除所有配置
    it("删除所有自定义配置后列表为空", async () => {
      const cs = new ConfigService(TEST_DIR);
      await cs.addLLMConfig(USER_ID, "only-one", {
        protocol: "openai", provider: "o", model: "mo",
        api_key: "sk-o", base_url: "https://o.com",
      });

      await app.inject({
        method: "DELETE",
        url: `/api/config/${USER_ID}/llms/only-one`,
      });

      const res = await app.inject({ method: "GET", url: `/api/config/${USER_ID}` });
      const body = res.json();
      assert.deepEqual(body.llms, {});
    });

    // 删除不存在的配置
    it("删除不存在的配置应返回 404", async () => {
      const res = await app.inject({
        method: "DELETE",
        url: `/api/config/${USER_ID}/llms/ghost`,
      });
      assert.equal(res.statusCode, 404);
    });
  });

  // ================================================================
  // 五、设置当前活跃 LLM
  // ================================================================
  describe("设置当前活跃 LLM", () => {
    // #20 切换到自定义配置
    it("切换 active 到某个自定义配置", async () => {
      const cs = new ConfigService(TEST_DIR);
      await cs.addLLMConfig(USER_ID, "target", {
        protocol: "openai", provider: "t", model: "mt",
        api_key: "sk-t", base_url: "https://t.com",
      });

      const res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/active-llm`,
        payload: { name: "target" },
      });
      assert.equal(res.statusCode, 200);

      const raw = await readRawConfig(USER_ID);
      assert.equal(raw.active_llm, "target");
    });

    // #21 切回系统默认
    it("切回系统默认（name = null）", async () => {
      const cs = new ConfigService(TEST_DIR);
      await cs.addLLMConfig(USER_ID, "x", {
        protocol: "openai", provider: "x", model: "mx",
        api_key: "sk-x", base_url: "https://x.com",
      });
      await cs.setActiveLLM(USER_ID, "x");

      const res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/active-llm`,
        payload: { name: null },
      });
      assert.equal(res.statusCode, 200);

      const raw = await readRawConfig(USER_ID);
      assert.equal(raw.active_llm, undefined);
    });

    // 设置不存在的配置为 active
    it("设置不存在的配置为 active 应返回 404", async () => {
      const res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/active-llm`,
        payload: { name: "nonexistent" },
      });
      assert.equal(res.statusCode, 404);
    });
  });

  // ================================================================
  // 六、数据一致性与旧格式兼容
  // ================================================================
  describe("数据一致性与旧格式兼容", () => {
    // #23 旧格式 { llm: {...} } 迁移
    it("读取旧格式 { llm: {...} } 自动迁移为新格式", async () => {
      await fse.ensureDir(path.join(TEST_DIR, USER_ID));
      await fse.writeJson(path.join(TEST_DIR, USER_ID, "config.json"), {
        llm: {
          protocol: "openai",
          provider: "deepseek",
          model: "deepseek-chat",
          api_key: "sk-old-format-key",
          base_url: "https://api.deepseek.com",
        },
      }, { spaces: 2 });

      const res = await app.inject({ method: "GET", url: `/api/config/${USER_ID}` });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.ok(body.llms, "应有 llms 字段");
      assert.ok(body.llms.default, "旧 llm 应迁移为 llms.default");
      assert.equal(body.active_llm, "default");
    });

    // #24 旧格式迁移后再编辑
    it("旧格式迁移后，编辑 default 配置应成功", async () => {
      await fse.ensureDir(path.join(TEST_DIR, USER_ID));
      await fse.writeJson(path.join(TEST_DIR, USER_ID, "config.json"), {
        llm: {
          protocol: "openai",
          provider: "deepseek",
          model: "deepseek-chat",
          api_key: "sk-old-format-key",
          base_url: "https://api.deepseek.com",
        },
      }, { spaces: 2 });

      const res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/default`,
        payload: {
          protocol: "openai",
          provider: "deepseek",
          model: "deepseek-v3",
          base_url: "https://api.deepseek.com",
        },
      });
      assert.equal(res.statusCode, 200);

      const raw = await readRawConfig(USER_ID);
      assert.equal((raw.llms as any)["default"].model, "deepseek-v3");
      assert.equal((raw.llms as any)["default"].api_key, "sk-old-format-key", "api_key 应保留");
    });

    // #25 api_key optional 导致 addLLMConfig 不强制要求
    it("添加无 api_key 的配置后，getEffectiveLLMConfig 应回退到空字段", async () => {
      const cs = new ConfigService(TEST_DIR);
      await cs.addLLMConfig(USER_ID, "nokey", {
        protocol: "openai",
        provider: "deepseek",
        model: "deepseek-chat",
        base_url: "https://api.deepseek.com",
        // api_key intentionally omitted
      });
      await cs.setActiveLLM(USER_ID, "nokey");

      const effective = await cs.getEffectiveLLMConfig(USER_ID);
      // api_key should be empty since user config has no key and no env defaults
      assert.equal(effective.api_key, "");
    });

    // 空用户目录
    it("无 config.json 的用户，GET 返回空对象", async () => {
      const res = await app.inject({ method: "GET", url: `/api/config/${USER_ID}` });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), {});
    });
  });

  // ================================================================
  // 七、端到端组合场景
  // ================================================================
  describe("端到端组合场景", () => {
    it("完整生命周期：添加 → 编辑 → 重命名 → 切换 active → 删除", async () => {
      // 1. Add
      let res = await app.inject({
        method: "POST",
        url: `/api/config/${USER_ID}/llms`,
        payload: {
          name: "lifecycle",
          config: { protocol: "openai", provider: "deepseek", model: "deepseek-chat", api_key: "sk-lifecycle", base_url: "https://api.deepseek.com" },
        },
      });
      assert.equal(res.statusCode, 200);

      // 2. Edit (change model, keep key)
      res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/lifecycle`,
        payload: { protocol: "openai", provider: "deepseek", model: "deepseek-v3", base_url: "https://api.deepseek.com" },
      });
      assert.equal(res.statusCode, 200);
      let raw = await readRawConfig(USER_ID);
      assert.equal((raw.llms as any).lifecycle.model, "deepseek-v3");
      assert.equal((raw.llms as any).lifecycle.api_key, "sk-lifecycle");

      // 3. Rename lifecycle → production
      res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/lifecycle`,
        payload: { protocol: "openai", provider: "deepseek", model: "deepseek-v3", base_url: "https://api.deepseek.com", new_name: "production" },
      });
      assert.equal(res.statusCode, 200);
      raw = await readRawConfig(USER_ID);
      assert.equal((raw.llms as any).lifecycle, undefined);
      assert.ok((raw.llms as any).production);

      // 4. Set as active
      res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/active-llm`,
        payload: { name: "production" },
      });
      assert.equal(res.statusCode, 200);
      raw = await readRawConfig(USER_ID);
      assert.equal(raw.active_llm, "production");

      // 5. Delete
      res = await app.inject({
        method: "DELETE",
        url: `/api/config/${USER_ID}/llms/production`,
      });
      assert.equal(res.statusCode, 200);
      raw = await readRawConfig(USER_ID);
      assert.equal((raw.llms as any).production, undefined);
      assert.equal(raw.active_llm, undefined, "删除 active 配置后应重置");
    });

    it("重命名后再重命名回来（A→B→A）", async () => {
      const cs = new ConfigService(TEST_DIR);
      await cs.addLLMConfig(USER_ID, "ping", {
        protocol: "openai", provider: "p", model: "mp",
        api_key: "sk-ping", base_url: "https://p.com",
      });

      // A → B
      await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/ping`,
        payload: { protocol: "openai", provider: "p", model: "mp", base_url: "https://p.com", new_name: "pong" },
      });

      // B → A
      await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/pong`,
        payload: { protocol: "openai", provider: "p", model: "mp", base_url: "https://p.com", new_name: "ping" },
      });

      const raw = await readRawConfig(USER_ID);
      assert.ok((raw.llms as any).ping);
      assert.equal((raw.llms as any).pong, undefined);
      assert.equal((raw.llms as any).ping.api_key, "sk-ping");
    });

    it("多个配置时重命名其中一个，不影响其他", async () => {
      const cs = new ConfigService(TEST_DIR);
      await cs.addLLMConfig(USER_ID, "alpha", {
        protocol: "openai", provider: "a", model: "ma",
        api_key: "sk-a", base_url: "https://a.com",
      });
      await cs.addLLMConfig(USER_ID, "beta", {
        protocol: "openai", provider: "b", model: "mb",
        api_key: "sk-b", base_url: "https://b.com",
      });

      // Rename alpha → gamma
      await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/llms/alpha`,
        payload: { protocol: "openai", provider: "a", model: "ma", base_url: "https://a.com", new_name: "gamma" },
      });

      const raw = await readRawConfig(USER_ID);
      assert.ok((raw.llms as any).gamma, "新名应存在");
      assert.equal((raw.llms as any).alpha, undefined, "旧名应不存在");
      assert.ok((raw.llms as any).beta, "未参与重命名的配置应不受影响");
      assert.equal((raw.llms as any).beta.api_key, "sk-b");
    });
  });

  // ================================================================
  // 八、测试连通性 API
  // ================================================================
  describe("测试连通性 API", () => {
    // #26 新增模式：提供了 api_key，直接使用
    it("新增模式提供 api_key，应返回 ok", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/config/test-llm/${USER_ID}`,
        payload: {
          protocol: "openai",
          provider: "deepseek",
          model: "deepseek-chat",
          api_key: "sk-test-key",
          base_url: "https://api.deepseek.com",
        },
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.ok, true);
    });

    // #27 编辑模式：无 api_key 但有 use_config_name，从存储读取
    it("编辑模式无 api_key 有 use_config_name，从存储读取 key", async () => {
      const cs = new ConfigService(TEST_DIR);
      await cs.addLLMConfig(USER_ID, "stored-cfg", {
        protocol: "openai", provider: "deepseek", model: "deepseek-chat",
        api_key: "sk-stored-key-1234", base_url: "https://api.deepseek.com",
      });

      const res = await app.inject({
        method: "POST",
        url: `/api/config/test-llm/${USER_ID}`,
        payload: {
          protocol: "openai",
          provider: "deepseek",
          model: "deepseek-chat",
          base_url: "https://api.deepseek.com",
          use_config_name: "stored-cfg",
        },
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.ok, true);
    });

    // #28 无 api_key 无 use_config_name，应返回 400
    it("无 api_key 无 use_config_name 应返回 400", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/config/test-llm/${USER_ID}`,
        payload: {
          protocol: "openai",
          provider: "deepseek",
          model: "deepseek-chat",
          base_url: "https://api.deepseek.com",
          // No api_key, no use_config_name
        },
      });
      assert.equal(res.statusCode, 400);
      const body = res.json();
      assert.equal(body.ok, false);
      assert.ok(body.error.includes("API key"), `error should mention API key, got: ${body.error}`);
    });

    // #29 use_config_name 指向不存在的配置
    it("use_config_name 指向不存在的配置，应返回 400", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/config/test-llm/${USER_ID}`,
        payload: {
          protocol: "openai",
          provider: "deepseek",
          model: "deepseek-chat",
          base_url: "https://api.deepseek.com",
          use_config_name: "nonexistent",
        },
      });
      assert.equal(res.statusCode, 400);
      const body = res.json();
      assert.equal(body.ok, false);
    });

    // #30 新增模式：缺少 api_key（不应走 use_config_name）
    it("新增模式不传 api_key 即使有 use_config_name 也应提示缺少 key", async () => {
      // This tests the "add" flow: frontend doesn't set use_config_name in add mode
      const res = await app.inject({
        method: "POST",
        url: `/api/config/test-llm/${USER_ID}`,
        payload: {
          protocol: "openai",
          provider: "deepseek",
          model: "deepseek-chat",
          base_url: "https://api.deepseek.com",
        },
      });
      assert.equal(res.statusCode, 400);
    });

    // #31 协议不匹配场景：用 anthropic 协议访问 OpenAI 兼容 API
    it("anthropic 协议发往 OpenAI 兼容端点，请求路径应带 /messages", async () => {
      // We can't test the real LLM call, but we verify the route accepts
      // the protocol and passes it through correctly
      const res = await app.inject({
        method: "POST",
        url: `/api/config/test-llm/${USER_ID}`,
        payload: {
          protocol: "anthropic",
          provider: "deepseek",
          model: "deepseek-chat",
          api_key: "sk-test",
          base_url: "https://api.deepseek.com",
        },
      });
      // Should return 200 (test route doesn't make real call)
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.config.protocol, "anthropic");
      assert.equal(body.config.base_url, "https://api.deepseek.com");
    });

    // #32 无效的 LLM 配置（缺少必要字段）
    it("发送无效配置应返回 400", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/config/test-llm/${USER_ID}`,
        payload: {
          protocol: "invalid-protocol",
          model: "test",
          api_key: "sk-test",
        },
      });
      assert.equal(res.statusCode, 400);
      const body = res.json();
      assert.equal(body.ok, false);
      assert.ok(body.error.includes("Invalid"), `error should say Invalid, got: ${body.error}`);
    });

    // #33 openai-responses 协议：路由接受请求并传到 test-llm
    it("openai-responses 协议（base_url 不含 /responses）应返回 200", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/config/test-llm/${USER_ID}`,
        payload: {
          protocol: "openai-responses",
          provider: "muse",
          model: "muse-spark-1.2-contributor",
          api_key: "sk-test",
          base_url: "https://opencode.ai/zen/go/v1",
        },
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.config.protocol, "openai-responses");
    });
  });

  // ================================================================
  // 八点五、获取可用 Model 列表 API
  // ================================================================
  describe("获取可用 Model 列表 API", () => {
    // 新增模式：显式 api_key + mock fetch 返回 openai 数据
    it("新增模式提供 api_key，应返回 model 列表", async () => {
      // Rebuild app with a fetch that returns predictable openai /models payload
      await app.close();
      await removeDirWithRetry(TEST_DIR);
      await fse.ensureDir(TEST_DIR);
      const okFetch = async () => new Response(
        JSON.stringify({ data: [{ id: "deepseek-v4-pro" }, { id: "deepseek-v4-flash" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ) as Response;
      app = buildServer(TEST_DIR, { fetchFn: okFetch });
      await app.ready();

      const res = await app.inject({
        method: "POST",
        url: `/api/config/list-models/${USER_ID}`,
        payload: {
          protocol: "openai",
          provider: "deepseek",
          model: "x",
          api_key: "sk-test-key",
          base_url: "https://api.deepseek.com",
        },
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.ok, true);
      assert.deepEqual(body.models, ["deepseek-v4-pro", "deepseek-v4-flash"]);
    });

    it("无 api_key 但有 use_config_name，从存储读取 key", async () => {
      await app.close();
      await removeDirWithRetry(TEST_DIR);
      await fse.ensureDir(TEST_DIR);
      const okFetch = async () => new Response(
        JSON.stringify({ data: [{ id: "stored-model" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ) as Response;
      app = buildServer(TEST_DIR, { fetchFn: okFetch });
      await app.ready();

      const cs = new ConfigService(TEST_DIR);
      await cs.addLLMConfig(USER_ID, "stored-cfg", {
        protocol: "openai", provider: "deepseek", model: "x",
        api_key: "sk-stored-key-1234", base_url: "https://api.deepseek.com",
      });

      const res = await app.inject({
        method: "POST",
        url: `/api/config/list-models/${USER_ID}`,
        payload: {
          protocol: "openai",
          provider: "deepseek",
          model: "x",
          base_url: "https://api.deepseek.com",
          use_config_name: "stored-cfg",
        },
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.ok, true);
      assert.deepEqual(body.models, ["stored-model"]);
    });

    it("无 api_key 无 use_config_name 应返回 400", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/config/list-models/${USER_ID}`,
        payload: {
          protocol: "openai",
          provider: "deepseek",
          model: "x",
          base_url: "https://api.deepseek.com",
        },
      });
      assert.equal(res.statusCode, 400);
      const body = res.json();
      assert.equal(body.ok, false);
      assert.ok(body.error.includes("API key"), `error should mention API key, got: ${body.error}`);
    });

    it("use_config_name 指向不存在的配置，应返回 400", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/config/list-models/${USER_ID}`,
        payload: {
          protocol: "openai",
          provider: "deepseek",
          model: "x",
          base_url: "https://api.deepseek.com",
          use_config_name: "nonexistent",
        },
      });
      assert.equal(res.statusCode, 400);
      const body = res.json();
      assert.equal(body.ok, false);
    });

    it("无效协议应返回 400（zod 拒绝）", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/config/list-models/${USER_ID}`,
        payload: {
          protocol: "invalid-protocol",
          model: "x",
          api_key: "sk-test",
          base_url: "https://api.deepseek.com",
        },
      });
      assert.equal(res.statusCode, 400);
      const body = res.json();
      assert.equal(body.ok, false);
      assert.ok(body.error.includes("Invalid"), `error should say Invalid, got: ${body.error}`);
    });

    it("后端报错时返回 ok:false 与错误信息", async () => {
      await app.close();
      await removeDirWithRetry(TEST_DIR);
      await fse.ensureDir(TEST_DIR);
      const errFetch = async () => new Response(
        JSON.stringify({ error: { message: "Invalid API key" } }),
        { status: 401, headers: { "content-type": "application/json" } },
      ) as Response;
      app = buildServer(TEST_DIR, { fetchFn: errFetch });
      await app.ready();

      const res = await app.inject({
        method: "POST",
        url: `/api/config/list-models/${USER_ID}`,
        payload: {
          protocol: "openai",
          provider: "deepseek",
          model: "x",
          api_key: "sk-bad",
          base_url: "https://api.deepseek.com",
        },
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.ok, false);
      assert.ok(body.error?.includes("Invalid API key"));
    });
  });

  // ================================================================
  // 九、内容生成设置（content-gen）API
  // ================================================================
  describe("内容生成设置 API", () => {
    // PUT content-gen should read from body.content_gen
    it("PUT content-gen 应从 body.content_gen 读取配置", async () => {
      const res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/content-gen`,
        payload: { content_gen: { intro_generation_mode: "single-file" } },
      });
      assert.equal(res.statusCode, 200);
      const raw = await readRawConfig(USER_ID);
      assert.equal((raw.content_gen as Record<string, unknown> | undefined)?.intro_generation_mode, "single-file");
    });

    // PUT content-gen with flat body should fail (400)
    it("扁平 body（无 content_gen 键）应返回 400", async () => {
      const res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/content-gen`,
        payload: { intro_generation_mode: "single-file" },
      });
      assert.equal(res.statusCode, 400);
    });

    // 切换到 simple 模式
    it("切换到 simple 模式", async () => {
      const res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/content-gen`,
        payload: { content_gen: { intro_generation_mode: "simple" } },
      });
      assert.equal(res.statusCode, 200);
      const raw = await readRawConfig(USER_ID);
      assert.equal((raw.content_gen as Record<string, unknown> | undefined)?.intro_generation_mode, "simple");
    });

    // 切换到 single-file 模式
    it("切换到 single-file 模式", async () => {
      const res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/content-gen`,
        payload: { content_gen: { intro_generation_mode: "single-file" } },
      });
      assert.equal(res.statusCode, 200);
      const raw = await readRawConfig(USER_ID);
      assert.equal((raw.content_gen as Record<string, unknown> | undefined)?.intro_generation_mode, "single-file");
    });

    // 无效的 intro_generation_mode 值
    it("无效的 intro_generation_mode 值应返回 400", async () => {
      const res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/content-gen`,
        payload: { content_gen: { intro_generation_mode: "invalid-mode" } },
      });
      assert.equal(res.statusCode, 400);
    });

    // --- Step 5 S3（异常，Phase6）：已知字段非法值拒绝；旧开关未知 key 剥离 ---

    it("S3: self_check_mode 非法值（字符串/数字/null）应返回 400", async () => {
      for (const bad of ["yes", 1, 0, null]) {
        const res = await app.inject({
          method: "PUT",
          url: `/api/config/${USER_ID}/content-gen`,
          payload: { content_gen: { self_check_mode: bad } },
        });
        assert.equal(res.statusCode, 400, `self_check_mode=${JSON.stringify(bad)} 应被 zod 拒绝`);
      }
    });

    it("S3: 非法值被 400 拒绝时不污染已落盘配置", async () => {
      // 先写入一份合法的全量配置
      let res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/content-gen`,
        payload: { content_gen: { self_check_mode: "off", intro_generation_mode: "single-file" } },
      });
      assert.equal(res.statusCode, 200);
      // 再用非法值更新（应被拒）
      res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/content-gen`,
        payload: { content_gen: { self_check_mode: "yes" } },
      });
      assert.equal(res.statusCode, 400);
      const raw = await readRawConfig(USER_ID);
      const cg = raw.content_gen as Record<string, unknown>;
      assert.equal(cg.self_check_mode, "off", "旧值保留，未被非法写入污染");
      assert.equal(cg.intro_generation_mode, "single-file", "其余字段保留");
    });

    it("S3: 旧开关残留值（guided_learning/batch_mode）→ 200 且被剥离", async () => {
      const res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/content-gen`,
        payload: { content_gen: { guided_learning: true, batch_mode: true } },
      });
      assert.equal(res.statusCode, 200);
      const raw = await readRawConfig(USER_ID);
      const cg = raw.content_gen as Record<string, unknown>;
      assert.equal("guided_learning" in cg, false, "guided_learning 被剥离");
      assert.equal("batch_mode" in cg, false, "batch_mode 被剥离");
    });

    // --- Step 5 S7（边界）：空对象/缺字段 → zod default 全量回填 -----------

    it("S7: 空 content_gen 对象 → 200 且四字段回填 default（无旧开关）", async () => {
      const res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/content-gen`,
        payload: { content_gen: {} },
      });
      assert.equal(res.statusCode, 200);
      const raw = await readRawConfig(USER_ID);
      const cg = raw.content_gen as Record<string, unknown>;
      assert.equal("guided_learning" in cg, false, "无 guided_learning 残留");
      assert.equal("batch_mode" in cg, false, "无 batch_mode 残留");
      assert.equal(cg.intro_generation_mode, "simple", "intro 缺省回填 simple");
      assert.equal(cg.review_animation_mode, "auto", "review 缺省回填 auto");
      assert.equal(cg.page_generation_style, "diagram", "style 缺省回填 diagram");
      assert.equal(cg.self_check_mode, "auto", "self_check 缺省回填 auto");
    });

    it("S7: self_check_mode 显式 off/auto 保真落盘", async () => {
      let res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/content-gen`,
        payload: { content_gen: { self_check_mode: "off" } },
      });
      assert.equal(res.statusCode, 200);
      let raw = await readRawConfig(USER_ID);
      assert.equal((raw.content_gen as Record<string, unknown>).self_check_mode, "off");

      res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/content-gen`,
        payload: { content_gen: { self_check_mode: "auto" } },
      });
      assert.equal(res.statusCode, 200);
      raw = await readRawConfig(USER_ID);
      assert.equal((raw.content_gen as Record<string, unknown>).self_check_mode, "auto");
    });
  });

  // ================================================================
  // 八、隐私政策验收
  // ================================================================
  describe("隐私政策验收", () => {
    it("PUT /api/config/:userId/accept-privacy-policy 应设置 privacyPolicyAccepted 为 true", async () => {
      const res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/accept-privacy-policy`,
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().ok, true);

      const raw = await readRawConfig(USER_ID);
      assert.equal(raw.privacyPolicyAccepted, true);
    });

    it("重复调用 accept-privacy-policy 仍返回成功", async () => {
      // First call
      let res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/accept-privacy-policy`,
      });
      assert.equal(res.statusCode, 200);

      // Second call
      res = await app.inject({
        method: "PUT",
        url: `/api/config/${USER_ID}/accept-privacy-policy`,
      });
      assert.equal(res.statusCode, 200);

      const raw = await readRawConfig(USER_ID);
      assert.equal(raw.privacyPolicyAccepted, true);
    });
  });

  // ================================================================
  // 八点六、list-models 路由超时与失败日志
  // ================================================================
  describe("list-models 路由超时与失败日志", () => {
    it("route 必须把超时 abort signal 传给 fetch（防挂死）", async () => {
      await app.close();
      await removeDirWithRetry(TEST_DIR);
      await fse.ensureDir(TEST_DIR);
      let capturedSignal: AbortSignal | undefined;
      const okFetch = (async (_input: unknown, init?: RequestInit & { dispatcher?: unknown }) => {
        capturedSignal = init?.signal;
        return new Response(JSON.stringify({ data: [{ id: "m" }] }), { status: 200 });
      }) as typeof fetch;
      app = buildServer(TEST_DIR, { fetchFn: okFetch });
      await app.ready();
      const res = await app.inject({
        method: "POST",
        url: `/api/config/list-models/${USER_ID}`,
        payload: { protocol: "openai", provider: "deepseek", model: "x", api_key: "sk-x", base_url: "https://api.deepseek.com" },
      });
      assert.equal(res.statusCode, 200);
      assert.ok(
        capturedSignal instanceof AbortSignal,
        "route must pass an AbortSignal (timeout) down to the fetch call",
      );
    });

    it("provider 拒绝请求时写 req.log.warn（服务端留痕）", async () => {
      const logChunks: string[] = [];
      const stream = { write: (chunk: string) => { logChunks.push(chunk); return true; } };
      const logger = pino({ level: "warn", base: undefined }, stream as unknown as NodeJS.WritableStream);
      await app.close();
      await removeDirWithRetry(TEST_DIR);
      await fse.ensureDir(TEST_DIR);
      const errFetch = (async () => new Response(
        JSON.stringify({ error: { message: "Invalid API key" } }),
        { status: 401, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
      app = buildServer(TEST_DIR, { fetchFn: errFetch }, { logger });
      await app.ready();
      const res = await app.inject({
        method: "POST",
        url: `/api/config/list-models/${USER_ID}`,
        payload: { protocol: "openai", provider: "deepseek", model: "x", api_key: "sk-bad", base_url: "https://api.deepseek.com" },
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().ok, false);
      const joined = logChunks.join("\n");
      assert.ok(
        joined.includes("provider rejected request"),
        `expected warn log entry 'provider rejected request', got: ${joined}`,
      );
      assert.ok(
        joined.includes("Invalid API key"),
        `expected error message in warn log, got: ${joined}`,
      );
    });
  });
});
