/**
 * 路由层：skillBatch 常开 + 旧开关已删验证（Phase6 重写，原 B4 D1）。
 *
 * 用真实 mock OpenAI server（仿 chat-send-guided-learning.test.ts 模式）+ Fastify inject：
 *  - 默认 → 主循环请求体 tools 含 activate_skill（LLM 自主决定）
 *  - 盘上残留 batch_mode:true（旧 fallback 用户）→ 被忽略，仍走 Skill 路（无编排工具调用）
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import http from "node:http";
import fse from "fs-extra";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import { registerChatSendRoute } from "./chat-send-routes.js";
import { MapService } from "../services/map-service.js";
import { ConfigService } from "../services/config-service.js";
import { ChatService } from "../services/chat-service.js";
import { GitStateService } from "../services/git-state-service.js";
import { ReplayLogService } from "../services/replay-log-service.js";
import { activeTurnRegistry } from "../services/debug/active-turn-registry.js";
import { ACTIVATE_SKILL_TOOL_NAME } from "../agents/skills/activate-skill-tool.js";

const TEST_DIR = path.join(process.cwd(), "data-test-chat-skillbatch");
const MOCK_PORT = 18558;
const MOCK_BASE_URL = `http://localhost:${MOCK_PORT}/v1`;

function parseSSEEvents(body: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const chunk of body.split("\n\n")) {
    const dataLine = chunk.split("\n").find((l) => l.startsWith("data: "));
    if (!dataLine) continue;
    try { events.push(JSON.parse(dataLine.slice("data: ".length))); } catch { /* skip */ }
  }
  return events;
}

/** mock OpenAI server：记录每个请求体的 tools 名列表，返回单段文本流。 */
function createMockOpenAIServer(port: number): Promise<{ server: http.Server; toolNames: () => string[] }> {
  return new Promise((resolve) => {
    const receivedToolNames: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c.toString(); });
      req.on("end", () => {
        try {
          const parsed = JSON.parse(body) as { tools?: Array<{ function?: { name?: string } }> };
          for (const t of parsed.tools ?? []) {
            if (t.function?.name) receivedToolNames.push(t.function.name);
          }
        } catch { /* 非 chat 请求体忽略 */ }
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        const chunk = (content: string, finish: string | null) =>
          JSON.stringify({
            id: "skillbatch-test", object: "chat.completion.chunk", created: 1, model: "mock",
            choices: [{ index: 0, delta: { content }, finish_reason: finish }],
          });
        res.write(`data: ${chunk("好的", null)}\n\n`);
        res.write(`data: ${chunk("", "stop")}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    server.listen(port, () => resolve({
      server,
      toolNames: () => [...receivedToolNames],
    }));
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => err ? reject(err) : resolve());
  });
}

describe("Chat Send 路由 — skillBatch 常开（Phase6：旧开关已删）", () => {
  let app: FastifyInstance;
  let mockServer: http.Server;
  let getToolNames: () => string[];
  let configService: ConfigService;
  let mapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    const mock = await createMockOpenAIServer(MOCK_PORT);
    mockServer = mock.server;
    getToolNames = mock.toolNames;
    activeTurnRegistry.clear();

    const { config } = await import("../config.js");
    (config as { dataDir: string }).dataDir = TEST_DIR;

    mapService = new MapService(TEST_DIR);
    configService = new ConfigService(TEST_DIR);
    app = Fastify({ logger: false });
    app.register(cors, { origin: true });
    registerChatSendRoute(app, {
      chatService: new ChatService(TEST_DIR),
      configService,
      gitStateService: new GitStateService(TEST_DIR),
      replayLogService: new ReplayLogService(TEST_DIR),
      mapService,
    });
    await app.ready();

    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);
    await configService.addLLMConfig("user1", "mock-llm", {
      protocol: "openai", provider: "mock", model: "mock-model",
      api_key: "test-key", base_url: MOCK_BASE_URL,
    });
    await configService.setActiveLLM("user1", "mock-llm");
  });

  afterEach(async () => {
    await closeServer(mockServer);
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  async function setContentGen(): Promise<void> {
    // 全量 payload（Phase6：batch_mode/guided_learning 字段已删）
    await configService.updateContentGen("user1", {
      intro_generation_mode: "simple",
      review_animation_mode: "auto",
      page_generation_style: "diagram",
      self_check_mode: "auto",
    });
  }

  async function sendBatchMessage(): Promise<Array<Record<string, unknown>>> {
    const res = await app.inject({
      method: "POST",
      url: "/api/chat/user1",
      payload: { message: "批量生成3个数学页面" },
    });
    assert.equal(res.statusCode, 200, `chat 请求应成功（实际 ${res.statusCode}: ${res.body.slice(0, 200)}）`);
    return parseSSEEvents(res.body);
  }

  it("默认 → 主循环收到 activate_skill", async () => {
    await setContentGen();
    const events = await sendBatchMessage();
    assert.ok(events.find((e) => e.type === "done"), "应有 done 事件");
    assert.ok(getToolNames().includes(ACTIVATE_SKILL_TOOL_NAME), "主循环工具集应含 activate_skill");
  });

  it("盘上残留 batch_mode:true → 被忽略，仍走 Skill 路（旧分支已删）", async () => {
    await setContentGen();
    // 模拟旧 fallback 用户的脏 config：lazy 迁移 + zod 会清洗丢弃，路由不再读取
    const configPath = path.join(TEST_DIR, "user1", "config.json");
    const raw = await fse.readJson(configPath);
    raw.content_gen = { ...raw.content_gen, batch_mode: true, guided_learning: true };
    await fse.writeJson(configPath, raw, { spaces: 2 });
    const events = await sendBatchMessage();
    assert.ok(events.find((e) => e.type === "done"), "应有 done 事件");
    assert.ok(getToolNames().includes(ACTIVATE_SKILL_TOOL_NAME), "仍应下发 activate_skill（开关已删）");
    const orchestrationCalls = getToolNames().filter((n) =>
      ["write_subtask_spec", "dispatch_pending", "read_task_batch", "finalize_batch"].includes(n));
    assert.equal(orchestrationCalls.length, 0, `不得走旧编排流，实际收到: ${getToolNames().join(",")}`);
  });
});
