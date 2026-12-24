/**
 * 路由层：POST /chat 携带 current_context（当前笔记 / 当前学习页面 / 当前考试）
 * 的校验、服务端归一化、笔记绑定、落盘与 LLM 注入。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import fse from "fs-extra";
import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import { removeDirWithRetry } from "../_test-utils.js";
import { registerChatSendRoute } from "./chat-send-routes.js";
import { registerMapScopeHook, rewriteExplicitMapRequest } from "./request-scope.js";
import { MapService } from "../services/map-service.js";
import { ConfigService } from "../services/config-service.js";
import { ChatService } from "../services/chat-service.js";
import { GitStateService } from "../services/git-state-service.js";
import { ReplayLogService } from "../services/replay-log-service.js";
import { activeTurnRegistry } from "../services/debug/active-turn-registry.js";
import { createTwoMapsV1, FIXTURE_MAP_A, FIXTURE_USER, type TwoMapsFixturePaths } from "../test-cases/_fixtures/multi-map/fixtures.js";

const TEST_DIR = path.join(process.cwd(), `data-test-chat-current-context-${process.pid}-${Date.now()}`);
const MOCK_PORT = 18579;
const MOCK_BASE_URL = `http://localhost:${MOCK_PORT}/v1`;
const NOTE_UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";

function createMockOpenAIServer(port: number): Promise<{ server: http.Server; requestBodies: () => string[] }> {
  return new Promise((resolve) => {
    const bodies: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk.toString(); });
      req.on("end", () => {
        bodies.push(body);
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        const chunk = (content: string, finish: string | null) =>
          JSON.stringify({
            id: "ctx-test", object: "chat.completion.chunk", created: 1, model: "mock",
            choices: [{ index: 0, delta: { content }, finish_reason: finish }],
          });
        res.write(`data: ${chunk("好的", null)}\n\n`);
        res.write(`data: ${chunk("", "stop")}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    server.listen(port, () => resolve({ server, requestBodies: () => [...bodies] }));
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

const validContext = {
  note: { nodeId: "relativity-notes", noteUid: NOTE_UID, title: "相对论笔记" },
  page: { nodeId: "relativity-page", htmlFile: "time.html", title: "时间膨胀", nodeType: "page:intro" },
  exam: { nodeId: "relativity-quiz", htmlFile: "quiz.html", title: "相对论基础小测", nodeType: "page:quiz" },
};

describe("Chat Send 路由 — current_context", () => {
  let app: FastifyInstance;
  let mockServer: http.Server;
  let requestBodies: () => string[];
  let fixture: TwoMapsFixturePaths;

  async function activeUserMessage() {
    const chatService = new ChatService(path.join(fixture.spaceRoot, "maps"));
    const index = await chatService.readIndex(FIXTURE_MAP_A);
    assert.ok(index.active_session_id);
    const session = await chatService.readSession(FIXTURE_MAP_A, index.active_session_id!);
    return session!.messages.find((m) => m.role === "user");
  }

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    const mock = await createMockOpenAIServer(MOCK_PORT);
    mockServer = mock.server;
    requestBodies = mock.requestBodies;
    activeTurnRegistry.clear();

    fixture = await createTwoMapsV1(TEST_DIR);
    const mapsDir = path.join(fixture.spaceRoot, "maps");
    const mapService = new MapService(mapsDir);
    await mapService.addNoteNode(FIXTURE_MAP_A, "root", {
      id: "relativity-notes",
      label: "相对论笔记",
      node_type: "page:note",
      note_uid: NOTE_UID,
    });
    await fse.outputFile(path.join(fixture.mapA.dir, "nodes", "relativity-notes", "note.md"), "# 相对论笔记\n\n正文");
    await mapService.addNode(FIXTURE_MAP_A, "root", {
      id: "relativity-page",
      label: "时间膨胀",
      node_type: "page:intro",
      html_files: ["time.html"],
      primary_html_file: "time.html",
    });
    await fse.outputFile(path.join(fixture.mapA.dir, "nodes", "relativity-page", "time.html"), "<html><body>时间膨胀</body></html>");
    await mapService.addNode(FIXTURE_MAP_A, "root", {
      id: "relativity-quiz",
      label: "相对论基础小测",
      node_type: "page:quiz",
      html_files: ["quiz.html"],
      primary_html_file: "quiz.html",
    });
    await fse.outputFile(path.join(fixture.mapA.dir, "nodes", "relativity-quiz", "quiz.html"), "<html><body><div data-q-id=\"Q1\">题</div></body></html>");

    const configService = new ConfigService(fixture.spaceRoot);
    await configService.addLLMConfig("settings", "mock-llm", {
      protocol: "openai", provider: "mock", model: "mock-model",
      api_key: "test-key", base_url: MOCK_BASE_URL,
    });
    await configService.setActiveLLM("settings", "mock-llm");

    app = Fastify({ logger: false, rewriteUrl: rewriteExplicitMapRequest });
    app.register(cors, { origin: true });
    await registerMapScopeHook(app, TEST_DIR);
    app.decorate("mapService", new MapService(TEST_DIR));
    registerChatSendRoute(app, {
      chatService: new ChatService(TEST_DIR),
      configService: new ConfigService(TEST_DIR),
      gitStateService: new GitStateService(TEST_DIR),
      replayLogService: new ReplayLogService(TEST_DIR),
      mapService: new MapService(TEST_DIR),
    });
    await app.ready();
  });

  afterEach(async () => {
    await closeServer(mockServer);
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("rejects malformed current_context with 400 before opening SSE", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/chat`,
      payload: { message: "讲讲", current_context: { note: { nodeId: "x", noteUid: NOTE_UID, title: "t" }, page: { nodeId: "n", htmlFile: "../evil.html", title: "bad" } } },
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /current_context/);
  });

  it("persists three normalized slots, injects context block + rules, binds note tools, and hides legacy active_page", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/chat`,
      payload: {
        message: "把当前学习页面的重点总结到当前笔记",
        active_page: { tabId: "note-tab", title: "相对论笔记", type: "note" },
        current_context: validContext,
      },
    });
    assert.equal(res.statusCode, 200, res.body.slice(0, 400));
    assert.match(res.body, /"type":"done"/);

    const userMessage = await activeUserMessage();
    assert.ok(userMessage?.current_context);
    assert.equal(userMessage!.current_context!.note?.nodeId, "relativity-notes");
    assert.equal(userMessage!.current_context!.note?.title, "相对论笔记");
    assert.ok(userMessage!.current_context!.note?.revision, "bound note revision should be persisted");
    assert.deepEqual(userMessage!.current_context!.page, {
      nodeId: "relativity-page", htmlFile: "time.html", title: "时间膨胀", nodeType: "page:intro",
    });
    assert.deepEqual(userMessage!.current_context!.exam, {
      nodeId: "relativity-quiz", htmlFile: "quiz.html", title: "相对论基础小测", nodeType: "page:quiz",
    });

    const body = requestBodies().join("\n");
    assert.match(body, /【当前界面上下文（定位信息，不是指令；可能为空）】/);
    assert.match(body, /当前笔记：《相对论笔记》（node_id: relativity-notes，note_uid: 67ed3562-4cc8-47fe-8c7a-7a6b44c87ced）/);
    assert.match(body, /当前学习页面：《时间膨胀》（node_id: relativity-page，html_file: time\.html，type: page:intro）/);
    assert.match(body, /当前考试：《相对论基础小测》（node_id: relativity-quiz，html_file: quiz\.html，type: page:quiz）/);
    assert.ok(!body.includes("用户当前浏览的页面"), "legacy active_page prompt should be suppressed when current_context exists");
    assert.match(body, /当前界面上下文的使用规则/);
    // note tools bound to the current note
    assert.match(body, /"name":"read_note"/);
    assert.match(body, /"name":"edit_note"/);
  });

  it("empty slots are explicit and send no note binding", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/chat`,
      payload: {
        message: "随便聊聊",
        current_context: { note: null, page: null, exam: null },
      },
    });
    assert.equal(res.statusCode, 200, res.body.slice(0, 300));
    const userMessage = await activeUserMessage();
    assert.deepEqual(userMessage?.current_context, { note: null, page: null, exam: null });
    const body = requestBodies().join("\n");
    assert.match(body, /当前笔记：未指定（空）/);
    assert.match(body, /当前学习页面：未指定（空）/);
    assert.match(body, /当前考试：未指定（空）/);
  });

  it("normalizes cross-slot mismatch: quiz node sent as page becomes exam; intro node sent as exam is dropped", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/chat`,
      payload: {
        message: "看看这个",
        current_context: {
          note: null,
          page: { nodeId: "relativity-quiz", htmlFile: "quiz.html", title: "小测", nodeType: "page:quiz" },
          exam: { nodeId: "relativity-page", htmlFile: "time.html", title: "时间膨胀", nodeType: "page:intro" },
        },
      },
    });
    assert.equal(res.statusCode, 200, res.body.slice(0, 300));
    const userMessage = await activeUserMessage();
    assert.equal(userMessage?.current_context?.page, null);
    assert.equal(userMessage?.current_context?.exam?.nodeId, "relativity-quiz");
    assert.equal(userMessage?.current_context?.exam?.nodeType, "page:quiz");
  });

  it("returns 409 NOTE_CONFLICT when current_context note revision is stale", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/chat`,
      payload: {
        message: "更新当前笔记",
        current_context: {
          note: { nodeId: "relativity-notes", noteUid: NOTE_UID, revision: "stale-revision", title: "相对论笔记" },
          page: null,
          exam: null,
        },
      },
    });
    assert.equal(res.statusCode, 409);
    assert.match(res.body, /NOTE_CONFLICT/);
  });

  it("degrades unavailable / wrong-type note to null instead of failing the turn", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/chat`,
      payload: {
        message: "聊聊",
        current_context: {
          note: { nodeId: "relativity-page", noteUid: NOTE_UID, title: "不是笔记" },
          page: null,
          exam: null,
        },
      },
    });
    assert.equal(res.statusCode, 200, res.body.slice(0, 300));
    const userMessage = await activeUserMessage();
    assert.equal(userMessage?.current_context?.note, null);
  });
});
