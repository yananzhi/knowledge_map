import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CURRENT_CONFIG_VERSION, UserConfigSchema } from "@knowledge-world/shared";
import { ConfigService } from "./config-service.js";
import { ChatService } from "./chat-service.js";
import { resolveSessionEffectiveLlm } from "./session-llm-resolver.js";

const gateway = {
  name: "Gateway",
  protocol: "openai",
  provider: "custom",
  base_url: "https://gateway.example.test/v1",
  api_key: "test-credential",
  default_model: "small",
  models: [
    { model: "small", max_tokens: 1024, vision: false, proxy_url: "http://127.0.0.1:7890" },
    { model: "large", max_tokens: 2048, context_window_tokens: 32768, vision: true },
  ],
};

async function fixture(run: (config: ConfigService, dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "kw-llm-connections-"));
  try {
    await run(new ConfigService(dir), dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("upgrades V15 configuration without changing its default model or saved credential", () => fixture(async (config, dir) => {
  const file = join(dir, "local", "config.json");
  await mkdir(join(dir, "local"));
  await writeFile(file, JSON.stringify({
    _version: 15,
    active_llm: "Old gateway",
    llms: { "Old gateway": { protocol: "openai", base_url: gateway.base_url, model: "small", max_tokens: 1024, api_key: gateway.api_key } },
  }));
  const value = await config.readConnections("local");
  assert.ok(value.active_llm);
  assert.equal(value.llms[value.active_llm].name, "Old gateway");
  assert.equal(value.llms[value.active_llm].models[0].max_tokens, 1024);
  assert.equal((await config.getEffectiveLLMConfig("local")).api_key, gateway.api_key);
  assert.equal(JSON.parse(await readFile(file, "utf8"))._version, CURRENT_CONFIG_VERSION);
}));

test("V18 settings upgrade with automatic compaction disabled and preserve the setting on update", () => fixture(async (config, dir) => {
  const current = await config.addConnection("local", gateway);
  const file = join(dir, "local", "config.json");
  await config.updateLanguage("local", "zh-TW");
  const { auto_compaction_enabled: _disabled, ...v18 } = await config.readConnections("local");
  await writeFile(file, JSON.stringify({ ...v18, _version: 18 }));
  const upgraded = await config.readConnections("local");
  assert.equal(upgraded.auto_compaction_enabled, false);
  assert.equal(upgraded.active_llm, current);
  assert.deepEqual(upgraded, { ...v18, _version: CURRENT_CONFIG_VERSION, auto_compaction_enabled: false });
  await config.updateAutoCompactionEnabled("local", true);
  assert.equal((await config.readConnections("local")).auto_compaction_enabled, true);
  assert.equal(JSON.parse(await readFile(file, "utf8"))._version, CURRENT_CONFIG_VERSION);
}));

test("writeConfig persists an explicit automatic compaction preference", () => fixture(async config => {
  await config.writeConfig("local", UserConfigSchema.parse({ auto_compaction_enabled: true, language: "en-US" }));
  assert.equal((await config.readConnections("local")).auto_compaction_enabled, true);
}));

test("copies credentials and all model params once under concurrent writes", () => fixture(async (config) => {
  const source = await config.addConnection("local", gateway);
  const results = await Promise.allSettled([
    config.copyConnection("local", source, "Clone"),
    config.copyConnection("local", source, "Clone"),
    config.copyConnection("local", source, "Other"),
  ]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 2);
  const state = await config.readConnections("local");
  const copy = Object.values(state.llms).find(item => item.name === "Clone");
  assert.deepEqual(copy?.models, state.llms[source].models);
  assert.ok(copy?.api_key === gateway.api_key);
  assert.equal(state.active_llm, source);
  await config.deleteConnection("local", source);
  assert.ok(Object.values((await config.readConnections("local")).llms).some(item => item.name === "Clone"));
}));

test("settings reseeded with the map version retain their connection IDs and models", () => fixture(async (config, dir) => {
  const id = await config.addConnection("local", gateway);
  const original = await config.readConnections("local");
  const file = join(dir, "local", "config.json");
  await writeFile(file, JSON.stringify({ ...original, _version: 17 }));

  assert.deepEqual(await config.readConnections("local"), original);
  assert.equal((await config.getEffectiveLLMConfig("local")).api_key, gateway.api_key);
  assert.equal(original.active_llm, id);
  assert.equal(JSON.parse(await readFile(file, "utf8"))._version, CURRENT_CONFIG_VERSION);
}));

test("initial legacy settings written with the map version can be edited", () => fixture(async (config, dir) => {
  const file = join(dir, "local", "config.json");
  await mkdir(join(dir, "local"));
  await writeFile(file, JSON.stringify({
    _version: 17,
    privacyPolicyAccepted: true,
    llms: { Gateway: { protocol: "openai", base_url: gateway.base_url, model: "small", api_key: gateway.api_key } },
    active_llm: "Gateway",
  }));

  const state = await config.readConnections("local");
  assert.equal(state.privacyPolicyAccepted, true);
  assert.equal((await config.getEffectiveLLMConfig("local")).model, "small");
  await config.updateLanguage("local", "en-US");
  assert.equal((await config.readConnections("local")).language, "en-US");
}));

test("unknown future settings versions are rejected without rewriting the file", () => fixture(async (config, dir) => {
  await config.addConnection("local", gateway);
  const file = join(dir, "local", "config.json");
  const future = JSON.stringify({ ...await config.readConnections("local"), _version: 20 });
  await writeFile(file, future);

  await assert.rejects(config.readConnections("local"), /Unsupported settings version/);
  assert.equal(await readFile(file, "utf8"), future);
}));

test("rejects invalid lists and preserves the saved connection", () => fixture(async (config) => {
  const id = await config.addConnection("local", gateway);
  await assert.rejects(config.updateConnection("local", id, { ...gateway, models: [gateway.models[0], gateway.models[0]] }));
  await assert.rejects(config.updateConnection("local", id, { ...gateway, default_model: "missing" }));
  assert.equal((await config.readConnections("local")).llms[id].models.length, 2);
}));

test("session selection uses row parameters and falls back when that row is removed", () => fixture(async (config, dir) => {
  const id = await config.addConnection("local", gateway);
  const chat = new ChatService(dir);
  const session = await chat.createSession("local");
  await chat.setSessionModel("local", session.id, { selection: { config_id: id, model: "large" } });
  const read = () => resolveSessionEffectiveLlm(config, chat, { configUserId: "local", chatUserId: "local", sessionId: session.id });
  const selected = await read();
  assert.equal(selected.config.model, "large");
  assert.equal(selected.config.max_tokens, 2048);
  assert.equal(selected.config.context_window_tokens, 32768);
  assert.equal(selected.config.vision, true);
  assert.equal(selected.config.proxy_url, undefined, "large 模型留空代理 = 直连");
  await config.updateConnection("local", id, { ...gateway, name: "Renamed", models: [gateway.models[0]] });
  const fallback = await read();
  assert.equal(fallback.config.model, "small");
  assert.equal(fallback.config.proxy_url, "http://127.0.0.1:7890", "回退到 small 时用该模型自己的代理");
  assert.ok(fallback.staleOverride);
}));

for (const version of [16, 17]) {
  test(`V${version} 连接级 proxy_url 迁移到各模型（已有模型级代理保留）`, () => fixture(async (config, dir) => {
    const userDir = join(dir, "local");
    const file = join(userDir, "config.json");
    await mkdir(userDir);
    await writeFile(file, JSON.stringify({
      _version: version,
      active_llm: "conn-1",
      llms: {
        "conn-1": {
          name: "Gateway",
          protocol: "openai",
          provider: "custom",
          base_url: "https://gateway.example/v1",
          api_key: "saved-key",
          proxy_url: "http://127.0.0.1:7890",
          default_model: "model-a",
          models: [{ model: "model-a" }, { model: "model-b", proxy_url: "http://127.0.0.1:8888" }],
        },
      },
    }));
    const state = await config.readConnections("local");
    const connection = state.llms["conn-1"];
    assert.equal(connection.models[0].proxy_url, "http://127.0.0.1:7890");
    assert.equal(connection.models[1].proxy_url, "http://127.0.0.1:8888");
    assert.equal("proxy_url" in connection, false);
    assert.equal(JSON.parse(await readFile(file, "utf8"))._version, CURRENT_CONFIG_VERSION);
  }));
}

test("V15 legacy proxy_url 迁移到该配置唯一模型的模型级代理", () => fixture(async (config, dir) => {
  const userDir = join(dir, "local");
  const file = join(userDir, "config.json");
  await mkdir(userDir);
  await writeFile(file, JSON.stringify({
    _version: 15,
    active_llm: "Legacy",
    llms: {
      Legacy: {
        protocol: "openai", provider: "custom", base_url: "https://legacy.example/v1",
        model: "legacy-model", api_key: "saved-key", proxy_url: "http://127.0.0.1:7890",
      },
    },
  }));
  const state = await config.readConnections("local");
  const migrated = Object.values(state.llms)[0];
  assert.equal(migrated.models[0].model, "legacy-model");
  assert.equal(migrated.models[0].proxy_url, "http://127.0.0.1:7890");
  assert.equal("proxy_url" in migrated, false);
  assert.equal(JSON.parse(await readFile(file, "utf8"))._version, CURRENT_CONFIG_VERSION);
}));
