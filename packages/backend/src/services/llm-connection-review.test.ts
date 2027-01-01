import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import { CURRENT_CONFIG_VERSION } from "@knowledge-world/shared";
import { registerChatSessionRoutes } from "../routes/chat-session-routes.js";
import { ChatService } from "./chat-service.js";
import { ConfigService } from "./config-service.js";
import { upgradeUserData } from "./data-migrators.js";
import { activeTurnRegistry } from "./debug/active-turn-registry.js";
import { GitStateService } from "./git-state-service.js";
import { legacyConnectionId } from "./migration/llm-connections.js";
import { resolveSessionEffectiveLlm } from "./session-llm-resolver.js";

const user = "local";
const legacyLlm = {
  protocol: "openai",
  provider: "custom",
  base_url: "https://gateway.example.test/v1",
  api_key: "test-credential",
  model: "deepseek-v4.1-flash",
};
const connection = {
  name: "Default gateway",
  protocol: legacyLlm.protocol,
  provider: legacyLlm.provider,
  base_url: legacyLlm.base_url,
  api_key: legacyLlm.api_key,
  default_model: "deepseek-v4.1-flash",
  models: [{ model: "deepseek-v4.1-flash", thinking_effort: "low" }, { model: "gpt-6-luna", thinking_effort: "high" }],
};

async function fixture(run: (dir: string, config: ConfigService, chat: ChatService) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "kw-llm-review-"));
  try {
    await run(dir, new ConfigService(dir), new ChatService(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function seedV15(dir: string, llms: Record<string, object>, active = "Original", key = user) {
  const file = join(dir, key, "config.json");
  const original = JSON.stringify({ _version: 15, active_llm: active, llms });
  await mkdir(join(dir, key));
  await writeFile(file, original);
  return { file, original };
}

test("V1 map migration keeps its single configuration readable through the V16 conversion", () =>
  fixture(async (dir, config) => {
    const userDir = join(dir, user);
    const file = join(userDir, "config.json");
    await mkdir(userDir);
    await writeFile(join(userDir, "map.json"), JSON.stringify({ _version: 1, branches: [] }));
    await writeFile(file, JSON.stringify({ _version: 1, llm: legacyLlm }));
    const result = await upgradeUserData(user, dir, {
      ensureRepo: async () => {},
      autoCommit: async () => ({ fullHash: "fixture" }),
      resetToCommit: async () => {},
    });
    assert.equal(result.success, true);
    const settings = await config.readConnections(user);
    assert.equal(settings.active_llm, legacyConnectionId("default"));
    assert.equal(settings.llms[legacyConnectionId("default")].models[0].model, legacyLlm.model);
    assert.equal(settings.llms[legacyConnectionId("default")].api_key, legacyLlm.api_key);
    assert.equal(JSON.parse(await readFile(file, "utf8"))._version, CURRENT_CONFIG_VERSION);
  }));

test("an upgrade validation failure retains the V15 file and keeps its usable model and proxy available", () =>
  fixture(async (dir, config) => {
    const proxy = "http://127.0.0.1:7890";
    const { file, original } = await seedV15(dir, {
      Original: { ...legacyLlm, proxy_url: proxy },
      Incomplete: { ...legacyLlm, model: "" },
    }, "Original", "settings");
    const effective = await config.getEffectiveLLMConfig("settings");
    assert.equal(effective.model, legacyLlm.model);
    assert.equal(effective.proxy_url, proxy);
    const { state, migration_error } = await config.readConnectionSettings("settings");
    assert.equal(migration_error, "validation");
    assert.equal(state.llms[legacyConnectionId("Original")].proxy?.url, proxy);
    await assert.rejects(config.addConnection("settings", connection), { code: "migration-failed" });
    assert.equal(await readFile(file, "utf8"), original);
  }));

test("older Google values outside the adapter limit do not prevent V16 migration", () =>
  fixture(async (dir, config) => {
    const { file } = await seedV15(dir, {
      Original: { ...legacyLlm, protocol: "google", model: "gemini-test", max_tokens: 65537 },
    });
    const migrated = await config.readConnections(user);
    assert.equal(migrated.llms[legacyConnectionId("Original")].models[0].max_tokens, undefined);
    assert.equal(JSON.parse(await readFile(file, "utf8"))._version, CURRENT_CONFIG_VERSION);
  }));

test("legacy selections survive rename but do not attach to a new config with the same name", () =>
  fixture(async (dir, config, chat) => {
    await seedV15(dir, { Original: legacyLlm, Other: { ...legacyLlm, model: "fallback" } }, "Other");
    const session = await chat.createSession(user);
    await chat.setSessionModel(user, session.id, { llm_name: "Original" });
    const resolve = () => resolveSessionEffectiveLlm(config, chat, { configUserId: user, chatUserId: user, sessionId: session.id });
    const oldId = legacyConnectionId("Original");
    const original = (await config.readConnections(user)).llms[oldId];
    await config.updateConnection(user, oldId, { ...original, name: "Renamed" });
    assert.equal((await resolve()).llmName, "Renamed");
    await config.deleteConnection(user, oldId);
    await config.addConnection(user, { ...original, name: "Original" });
    const effective = await resolve();
    assert.equal(effective.llmName, "Other");
    assert.equal(effective.staleOverride, "Original");
  }));

async function api(dir: string, config: ConfigService, chat: ChatService) {
  const app = Fastify();
  app.register(async instance => registerChatSessionRoutes(instance, {
    chatService: chat, configService: config, gitStateService: new GitStateService(dir),
  }));
  await app.ready();
  return app;
}

test("selecting a model without a saved key is rejected before session write", () =>
  fixture(async (dir, config, chat) => {
    await seedV15(dir, { Original: { ...legacyLlm, api_key: undefined } });
    const session = await chat.createSession(user);
    const app = await api(dir, config, chat);
    try {
      const res = await app.inject({
        method: "POST", url: `/api/chat/${user}/sessions/${session.id}/model`,
        payload: { selection: { config_id: legacyConnectionId("Original"), model: legacyLlm.model } },
      });
      assert.equal(res.statusCode, 404);
      assert.equal(res.json().error, "model-unavailable");
      assert.equal((await chat.readSession(user, session.id))?.llm_selection, undefined);
    } finally {
      await app.close();
    }
  }));

test("obsolete and malformed selection bodies are rejected without changing session state", () =>
  fixture(async (dir, config, chat) => {
    await config.addConnection(user, connection);
    const session = await chat.createSession(user);
    const app = await api(dir, config, chat);
    try {
      for (const payload of [{ llm_name: connection.name }, { selection: { config_id: "missing" } }]) {
        const res = await app.inject({ method: "POST", url: `/api/chat/${user}/sessions/${session.id}/model`, payload });
        assert.equal(res.statusCode, 400);
      }
      const loaded = await chat.readSession(user, session.id);
      assert.equal(loaded?.llm_selection, undefined);
      assert.equal(loaded?.llm_name, undefined);
    } finally {
      await app.close();
    }
  }));

test("a turn queued during the settings read locks the session selection write", () =>
  fixture(async (dir, config, chat) => {
    const id = await config.addConnection(user, connection);
    const session = await chat.createSession(user);
    let markReadStarted!: () => void;
    const readStarted = new Promise<void>(resolve => { markReadStarted = resolve; });
    let resumeRead!: () => void;
    const readPaused = new Promise<void>(resolve => { resumeRead = resolve; });
    class PausedConfigService extends ConfigService {
      override async readConnections(dirKey: string) {
        markReadStarted();
        await readPaused;
        return super.readConnections(dirKey);
      }
    }
    const app = await api(dir, new PausedConfigService(dir), chat);
    try {
      const save = app.inject({
        method: "POST", url: `/api/chat/${user}/sessions/${session.id}/model`,
        payload: { selection: { config_id: id, model: "gpt-6-luna" } },
      });
      await readStarted;
      const turn = activeTurnRegistry.register({ userId: user, sessionId: session.id, controller: new AbortController() });
      try {
        resumeRead();
        const result = await save;
        assert.equal(result.statusCode, 409);
        assert.equal(result.json().error, "streaming-locked");
        assert.equal((await chat.readSession(user, session.id))?.llm_selection, undefined);
      } finally {
        turn.dispose();
      }
    } finally {
      await app.close();
    }
  }));

test("copy and unrelated updates from different service instances preserve each field", () =>
  fixture(async (dir, config) => {
    const id = await config.addConnection(user, connection);
    const other = new ConfigService(dir);
    const [copy] = await Promise.all([
      other.copyConnection(user, id, "Clone"),
      config.updateLanguage(user, "en-US"),
      other.acceptPrivacyPolicy(user),
    ]);
    const settings = await config.readConnections(user);
    assert.equal(settings.active_llm, id);
    assert.equal(settings.llms[copy].name, "Clone");
    assert.equal(settings.language, "en-US");
    assert.equal(settings.privacyPolicyAccepted, true);
  }));
