import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CURRENT_CONFIG_VERSION } from "@knowledge-world/shared";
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
    { model: "small", max_tokens: 1024, vision: false },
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
  assert.equal(JSON.parse(await readFile(file, "utf8"))._version, 16);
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
  const future = JSON.stringify({ ...await config.readConnections("local"), _version: 18 });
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
  await config.updateConnection("local", id, { ...gateway, name: "Renamed", models: [gateway.models[0]] });
  const fallback = await read();
  assert.equal(fallback.config.model, "small");
  assert.ok(fallback.staleOverride);
}));
