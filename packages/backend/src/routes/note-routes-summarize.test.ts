import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import fse from "fs-extra";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, it } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import { ConfigService } from "../services/config-service.js";
import { MapService } from "../services/map-service.js";
import { ChatService } from "../services/chat-service.js";
import { createTwoMapsV1, FIXTURE_MAP_A, FIXTURE_USER } from "../test-cases/_fixtures/multi-map/fixtures.js";
import { noteRoutes } from "./note-routes.js";
import { registerMapScopeHook, rewriteExplicitMapRequest } from "./request-scope.js";

const TEST_DIR = path.join(process.cwd(), "data-test-note-summarize-isolated");
const NOTE_ID = "area-notes";
const NOTE_UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
const MOCK_PORT = 18563;
let mapADir = "";

interface MockLlm {
  readonly server: http.Server;
  readonly requests: string[];
  setReply(value: string): void;
}

function createMockLlm(): Promise<MockLlm> {
  const requests: string[] = [];
  let reply = "```markdown\n## 总结\n\n**核心概念**：速度\n\n速度 ──> 位移变化率\n```";
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        requests.push(body);
        let parsed: { stream?: boolean } = {};
        try { parsed = JSON.parse(body) as { stream?: boolean }; } catch { /* ignore */ }
        if (parsed.stream === true) {
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          const chunk = (content: string, finish: string | null) =>
            JSON.stringify({
              id: "chatcmpl-note-summary",
              object: "chat.completion.chunk",
              created: 1,
              model: "mock-model",
              choices: [{ index: 0, delta: { content }, finish_reason: finish }],
            });
          res.write(`data: ${chunk(reply, null)}\n\n`);
          res.write(`data: ${chunk("", "stop")}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "chatcmpl-note-summary",
          object: "chat.completion",
          created: 1,
          model: "mock-model",
          choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 },
        }));
      });
    });
    server.listen(MOCK_PORT, "127.0.0.1", () => {
      resolve({
        server,
        requests,
        setReply: (value: string) => { reply = value; },
      });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function mapUrl(suffix: string): string {
  return `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/map/${suffix}`;
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, rewriteUrl: rewriteExplicitMapRequest });
  await registerMapScopeHook(app, TEST_DIR);
  app.decorate("mapService", new MapService(TEST_DIR));
  await app.register(noteRoutes);
  await app.ready();
  return app;
}

async function seedAssistantAnswer(content: string): Promise<{ sessionId: string; answerId: string }> {
  const chat = new ChatService(path.dirname(mapADir));
  const session = await chat.createSession(FIXTURE_MAP_A, { title: "note summary source" });
  const updated = await chat.appendMessage(FIXTURE_MAP_A, session.id, {
    role: "assistant",
    content,
    ts: "2026-12-16T00:00:00.000Z",
  });
  const answer = updated?.messages.at(-1);
  assert.ok(answer);
  return { sessionId: session.id, answerId: answer.id };
}

async function readNote(app: FastifyInstance): Promise<{ revision: string; markdown: string }> {
  const res = await app.inject({
    method: "GET",
    url: `${mapUrl(`nodes/${NOTE_ID}/note`)}?noteUid=${NOTE_UID}`,
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ revision: string; markdown: string }>();
}

describe("note summarize-message route", () => {
  let app: FastifyInstance;
  let mock: MockLlm;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    const fixture = await createTwoMapsV1(TEST_DIR);
    mapADir = fixture.mapA.dir;
    const mapService = new MapService(path.dirname(mapADir));
    await mapService.addNoteNode(FIXTURE_MAP_A, "root", {
      id: NOTE_ID,
      label: "Answer note",
      node_type: "page:note",
      note_uid: NOTE_UID,
    });
    await fse.outputFile(path.join(mapADir, "nodes", NOTE_ID, "note.md"), "Base body");
    mock = await createMockLlm();
    const configService = new ConfigService(fixture.spaceRoot);
    await configService.addLLMConfig("settings", "mock-llm", {
      protocol: "openai",
      provider: "mock",
      model: "mock-model",
      api_key: "test-key",
      base_url: `http://127.0.0.1:${MOCK_PORT}/v1`,
    });
    await configService.setActiveLLM("settings", "mock-llm");
    app = await buildApp();
  });

  afterEach(async () => {
    if (app) await app.close();
    await closeServer(mock.server);
    await removeDirWithRetry(TEST_DIR);
  });

  it("summarizes an answer for each mode and appends directly with an AI Git version", async () => {
    const answer = "让我检查一下页面结构，然后执行。\n\n## 知识\n\n速度是位移变化率，公式 $v = \\Delta x / \\Delta t$。";
    const { sessionId, answerId } = await seedAssistantAnswer(answer);
    const modes = [
      { mode: "detailed", label: "详细总结" },
      { mode: "classic", label: "经典总结" },
      { mode: "memory", label: "方便记忆总结" },
    ] as const;
    let expected = "Base body";

    for (const { mode, label } of modes) {
      const before = await readNote(app);
      assert.equal(before.markdown, expected);
      mock.setReply(`\`\`\`markdown\n## ${label}\n\n**核心概念**：速度\n\n速度 ──> 位移变化率\n\`\`\``);
      const res = await app.inject({
        method: "POST",
        url: mapUrl("notes/summarize-message"),
        payload: {
          requestId: randomUUID(),
          sessionId,
          answerId,
          mode,
          target: { kind: "existing", nodeId: NOTE_ID, noteUid: NOTE_UID, baseRevision: before.revision },
        },
      });
      assert.equal(res.statusCode, 200, res.body);
      const result = res.json() as {
        mode: string;
        markdown: string;
        revision: string;
        commit: string | null;
        snapshot: { markdown: string; revision: string };
      };
      assert.equal(result.mode, mode);
      assert.equal(result.markdown, `## ${label}\n\n**核心概念**：速度\n\n速度 ──> 位移变化率`);
      expected = expected.endsWith("\n")
        ? `${expected}\n${result.markdown}\n`
        : `${expected}\n\n${result.markdown}\n`;
      assert.equal(result.snapshot.markdown, expected);
      assert.equal(result.snapshot.revision, result.revision);
      assert.ok(result.commit);
      assert.notEqual(result.revision, before.revision);

      const requestBody = mock.requests.at(-1) ?? "";
      assert.match(requestBody, new RegExp(label));
      assert.match(requestBody, /忽略回答中的思考过程/);
    }

    const after = await readNote(app);
    assert.equal(after.markdown, expected);
    const historyRes = await app.inject({
      method: "GET",
      url: `${mapUrl(`nodes/${NOTE_ID}/note/history`)}?noteUid=${NOTE_UID}`,
    });
    assert.equal(historyRes.statusCode, 200, historyRes.body);
    const history = historyRes.json() as { entries: Array<{ source: string; summary: string }> };
    assert.equal(history.entries.length >= 3, true);
    assert.equal(history.entries[0]?.source, "ai");
    assert.match(history.entries[0]?.summary ?? "", /AI 总结（方便记忆总结）· Answer note/);
  });

  it("summarizes only selectedText when provided", async () => {
    const { sessionId, answerId } = await seedAssistantAnswer("第一段：详细推导。\n\n第二段：结论。");
    const before = await readNote(app);
    const res = await app.inject({
      method: "POST",
      url: mapUrl("notes/summarize-message"),
      payload: {
        requestId: randomUUID(),
        sessionId,
        answerId,
        selectedText: "第二段：结论。",
        mode: "classic",
        target: { kind: "existing", nodeId: NOTE_ID, noteUid: NOTE_UID, baseRevision: before.revision },
      },
    });
    assert.equal(res.statusCode, 200, res.body);
    const requestBody = mock.requests.at(-1) ?? "";
    assert.match(requestBody, /第二段：结论。/);
    assert.doesNotMatch(requestBody, /第一段：详细推导。/);
  });

  it("rejects missing session, missing answer, stale selection, stale revision, and says nothing was written", async () => {
    const missingSession = await app.inject({
      method: "POST",
      url: mapUrl("notes/summarize-message"),
      payload: {
        requestId: randomUUID(),
        sessionId: "missing-session",
        answerId: "missing-answer",
        mode: "classic",
        target: { kind: "existing", nodeId: NOTE_ID, noteUid: NOTE_UID, baseRevision: "r1" },
      },
    });
    assert.equal(missingSession.statusCode, 404);

    const { sessionId, answerId } = await seedAssistantAnswer("Answer body");
    const before = await readNote(app);
    const missingAnswer = await app.inject({
      method: "POST",
      url: mapUrl("notes/summarize-message"),
      payload: {
        requestId: randomUUID(),
        sessionId,
        answerId: "missing-answer",
        mode: "classic",
        target: { kind: "existing", nodeId: NOTE_ID, noteUid: NOTE_UID, baseRevision: before.revision },
      },
    });
    assert.equal(missingAnswer.statusCode, 404);

    const staleSelection = await app.inject({
      method: "POST",
      url: mapUrl("notes/summarize-message"),
      payload: {
        requestId: randomUUID(),
        sessionId,
        answerId,
        selectedText: "no longer there",
        mode: "classic",
        target: { kind: "existing", nodeId: NOTE_ID, noteUid: NOTE_UID, baseRevision: before.revision },
      },
    });
    assert.equal(staleSelection.statusCode, 409);

    const staleRevision = await app.inject({
      method: "POST",
      url: mapUrl("notes/summarize-message"),
      payload: {
        requestId: randomUUID(),
        sessionId,
        answerId,
        mode: "memory",
        target: { kind: "existing", nodeId: NOTE_ID, noteUid: NOTE_UID, baseRevision: "sha256:stale" },
      },
    });
    assert.equal(staleRevision.statusCode, 409, staleRevision.body);
    assert.equal((staleRevision.json() as { currentRevision?: string }).currentRevision, before.revision);

    const invalid = await app.inject({
      method: "POST",
      url: mapUrl("notes/summarize-message"),
      payload: {
        requestId: randomUUID(),
        sessionId,
        answerId,
        mode: "unknown",
        target: { kind: "existing", nodeId: NOTE_ID, noteUid: NOTE_UID, baseRevision: before.revision },
      },
    });
    assert.equal(invalid.statusCode, 400);

    assert.equal(await fse.readFile(path.join(mapADir, "nodes", NOTE_ID, "note.md"), "utf8"), "Base body");
  });
});
