/**
 * POST /api/chat/:userId/sessions/:sessionId/model（P0-3 会话级模型切换）
 * + GET session 的 effective_model 字段。
 * 真路由 + Fastify inject + 独立 ConfigService/ChatService（TEST_DIR）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { registerChatSessionRoutes } from "./chat-session-routes.js";
import { ChatService } from "../services/chat-service.js";
import { ConfigService } from "../services/config-service.js";
import { GitStateService } from "../services/git-state-service.js";
import { activeTurnRegistry } from "../services/debug/active-turn-registry.js";

const TEST_DIR = path.join(process.cwd(), "data-test-chat-session-model");
const USER = "user1";

async function seedLlms() {
  const config = new ConfigService(TEST_DIR);
  await config.addLLMConfig(USER, "ds", {
    protocol: "openai", provider: "opengo", model: "deepseek-v4.1-flash",
    api_key: "sk-ds", base_url: "https://opencode.ai/zen/go/v1", vision: true,
  });
  await config.addLLMConfig(USER, "gpt", {
    protocol: "openai", provider: "opengo", model: "gpt-6-luna",
    api_key: "sk-gpt", base_url: "https://opencode.ai/zen/go/v1",
  });
  await config.addLLMConfig(USER, "gpt-resp", {
    protocol: "openai-responses", provider: "huanvel", model: "gpt-6.2-sol",
    api_key: "sk-gr", base_url: "https://api.huanvel.com/",
  });
  await config.addLLMConfig(USER, "glm", {
    protocol: "anthropic", provider: "huoli", model: "GLM-5.1",
    api_key: "sk-glm", base_url: "https://www.huolilink.com",
  });
  await config.setActiveLLM(USER, "ds");
  const state = await config.readConnections(USER);
  return Object.fromEntries(Object.entries(state.llms).map(([id, llm]) => [llm.name, { config_id: id, model: llm.default_model }]));
}

describe("POST session/model (P0-3)", () => {
  let app: FastifyInstance;
  let selected: Awaited<ReturnType<typeof seedLlms>>;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    activeTurnRegistry.clear();
    selected = await seedLlms();
    app = Fastify({ logger: false });
    app.register(async (instance) => {
      registerChatSessionRoutes(instance, {
        chatService: new ChatService(TEST_DIR),
        configService: new ConfigService(TEST_DIR),
        gitStateService: new GitStateService(TEST_DIR),
      });
    });
    await app.ready();
  });

  afterEach(async () => {
    activeTurnRegistry.clear();
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("设置覆盖 → 会话落盘 + effective_model 指向新配置", async () => {
    const chat = new ChatService(TEST_DIR);
    const s = await chat.createSession(USER);
    const res = await app.inject({
      method: "POST", url: `/api/chat/${USER}/sessions/${s.id}/model`,
      payload: { selection: selected.gpt, thinking_effort: "xhigh" },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.success, true);
    assert.deepEqual(body.session.llm_selection, selected.gpt);
    assert.equal(body.session.thinking_effort, "xhigh");
    assert.equal(body.effective_model.llm_name, "gpt");
    assert.equal(body.effective_model.model, "gpt-6-luna");
    assert.equal(body.effective_model.thinking_effort, "xhigh");
    assert.equal(body.effective_model.from_session, true);
    const loaded = await chat.readSession(USER, s.id);
    assert.deepEqual(loaded?.llm_selection, selected.gpt);
  });

  it("null 清除 → 回退全局", async () => {
    const chat = new ChatService(TEST_DIR);
    const s = await chat.createSession(USER);
    await app.inject({
      method: "POST", url: `/api/chat/${USER}/sessions/${s.id}/model`,
      payload: { selection: selected.gpt },
    });
    const res = await app.inject({
      method: "POST", url: `/api/chat/${USER}/sessions/${s.id}/model`,
      payload: { selection: null },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().effective_model.llm_name, "ds");
    assert.equal(res.json().effective_model.from_session, false);
  });

  it("E3: 非法档位/非法协议 → 400 unsupported-effort，不写盘", async () => {
    const chat = new ChatService(TEST_DIR);
    const s = await chat.createSession(USER);
    // gpt-6-luna 不支持 max（chat 上限 xhigh）
    const r1 = await app.inject({
      method: "POST", url: `/api/chat/${USER}/sessions/${s.id}/model`,
      payload: { selection: selected.gpt, thinking_effort: "max" },
    });
    assert.equal(r1.statusCode, 400);
    assert.equal(r1.json().error, "unsupported-effort");
    // anthropic 协议不接受 effort（P0 只做 openai 系）
    const r2 = await app.inject({
      method: "POST", url: `/api/chat/${USER}/sessions/${s.id}/model`,
      payload: { selection: selected.glm, thinking_effort: "high" },
    });
    assert.equal(r2.statusCode, 400);
    assert.equal(r2.json().error, "unsupported-effort");
    // 非法 enum
    const r3 = await app.inject({
      method: "POST", url: `/api/chat/${USER}/sessions/${s.id}/model`,
      payload: { thinking_effort: "ultra" },
    });
    assert.equal(r3.statusCode, 400);
    const loaded = await chat.readSession(USER, s.id);
    assert.equal(loaded?.llm_selection, undefined);
    assert.equal(loaded!.thinking_effort, undefined);
  });

  it("responses 下 GPT max 合法 → 200", async () => {
    const chat = new ChatService(TEST_DIR);
    const s = await chat.createSession(USER);
    const res = await app.inject({
      method: "POST", url: `/api/chat/${USER}/sessions/${s.id}/model`,
      payload: { selection: selected["gpt-resp"], thinking_effort: "max" },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().effective_model.thinking_effort, "max");
  });

  it("未知配置 → 404 model-unavailable；未知会话 → 404", async () => {
    const chat = new ChatService(TEST_DIR);
    const s = await chat.createSession(USER);
    const r1 = await app.inject({
      method: "POST", url: `/api/chat/${USER}/sessions/${s.id}/model`,
      payload: { selection: { config_id: "nope", model: "gpt-6-luna" } },
    });
    assert.equal(r1.statusCode, 404);
    assert.equal(r1.json().error, "model-unavailable");
    const r2 = await app.inject({
      method: "POST", url: `/api/chat/${USER}/sessions/s_nope/model`,
      payload: { selection: selected.gpt },
    });
    assert.equal(r2.statusCode, 404);
  });

  it("流式中切换 → 409 streaming-locked", async () => {
    const chat = new ChatService(TEST_DIR);
    const s = await chat.createSession(USER);
    activeTurnRegistry.register({ userId: USER, sessionId: s.id, controller: new AbortController() });
    const res = await app.inject({
      method: "POST", url: `/api/chat/${USER}/sessions/${s.id}/model`,
      payload: { selection: selected.gpt },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, "streaming-locked");
  });

  it("GET session 附带 effective_model；删配置后 stale_override", async () => {
    const chat = new ChatService(TEST_DIR);
    const s = await chat.createSession(USER);
    await app.inject({
      method: "POST", url: `/api/chat/${USER}/sessions/${s.id}/model`,
      payload: { selection: selected.gpt },
    });
    const config = new ConfigService(TEST_DIR);
    await config.deleteLLMConfig(USER, "gpt");
    const res = await app.inject({ method: "GET", url: `/api/chat/${USER}/sessions/${s.id}` });
    assert.equal(res.statusCode, 200);
    const eff = res.json().effective_model;
    assert.equal(eff.llm_name, "ds");
    assert.equal(eff.stale_override, "gpt-6-luna");
  });
});
