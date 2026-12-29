import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import fse from "fs-extra";
import { expect, test, type Page } from "@playwright/test";
import {
  NoteCreateResultSchema,
  NoteSnapshotSchema,
} from "@knowledge-world/shared";
import { resetViewStateToMap } from "./e2e-view-state.js";

/**
 * note-rewrite.spec.ts — 整篇重写授权端到端验收（真前端 + 真后端 + 脚本化 mock LLM）。
 *
 * 复现生产事故：
 *   1. 用户在对话里明确要求“重排整篇并覆盖原文”（无选区）→ 发送时必须授权 rewrite，
 *      read_note → edit_note(rewrite) 一次成功，原笔记被整篇替换。
 *   2. 用户表述不明确 → edit_note(rewrite) 被拒 → 模型 ask_user 请用户确认 → 用户点确认后，
 *      同一轮内重试 edit_note(rewrite) 必须成功并覆盖原笔记。
 *
 * 只 mock 外部 LLM 边界（OpenAI-compatible SSE，含 tool_calls）；其余全走真实前后端。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_ROOT = path.resolve(__dirname, "../../backend/data");
const USER = "e2enoterewrite";
const MOCK_PORT = 18601;

const ORIGINAL_TEXT = "原始正文：牛顿第一定律。";
const REWRITTEN_MARKDOWN = "# 重排后的笔记\n\n## 一、总览\n\n重排后的正文：从牛顿到相对论。\n";

interface ToolCallSpec {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

type MockResponse = { readonly text: string } | { readonly toolCalls: readonly ToolCallSpec[] };

interface MockRequestRecord {
  readonly body: string;
}

function parseBody(body: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(body) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (part && typeof part === "object" && "text" in part && typeof (part as { text?: unknown }).text === "string") {
        return (part as { text: string }).text;
      }
      return JSON.stringify(part);
    }).join("");
  }
  if (content === null || content === undefined) return "";
  return JSON.stringify(content);
}

function writePlainReply(res: http.ServerResponse, text: string): void {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const base = { id: `chatcmpl-${randomUUID()}`, object: "chat.completion.chunk", created: 1, model: "mock-model" };
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

let toolCallSeq = 0;

function writeToolCallReply(res: http.ServerResponse, toolCalls: readonly ToolCallSpec[]): void {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const base = { id: `chatcmpl-${randomUUID()}`, object: "chat.completion.chunk", created: 1, model: "mock-model" };
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: null }, finish_reason: null }] })}\n\n`);
  toolCalls.forEach((call, index) => {
    const id = `call_${++toolCallSeq}_${index}`;
    res.write(`data: ${JSON.stringify({
      ...base,
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index,
            id,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          }],
        },
        finish_reason: null,
      }],
    })}\n\n`);
  });
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

function collectConversationState(parsed: Record<string, unknown>): {
  readCalls: number;
  editCalls: number;
  askCalls: number;
  revision: string | null;
} {
  const messages = Array.isArray(parsed.messages) ? parsed.messages as Array<Record<string, unknown>> : [];
  const callNameById = new Map<string, string>();
  let readCalls = 0;
  let editCalls = 0;
  let askCalls = 0;
  let revision: string | null = null;
  for (const message of messages) {
    if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
      for (const rawCall of message.tool_calls as Array<Record<string, unknown>>) {
        const id = typeof rawCall.id === "string" ? rawCall.id : "";
        const fn = rawCall.function && typeof rawCall.function === "object"
          ? rawCall.function as Record<string, unknown>
          : null;
        const name = fn && typeof fn.name === "string" ? fn.name : "";
        if (id) callNameById.set(id, name);
        if (name === "read_note") readCalls += 1;
        if (name === "edit_note") editCalls += 1;
        if (name === "ask_user") askCalls += 1;
      }
    }
    if (message.role === "tool") {
      const name = typeof message.tool_call_id === "string" ? callNameById.get(message.tool_call_id) : undefined;
      if (name === "read_note") {
        const content = textFromContent(message.content);
        const match = content.match(/"revision"\s*:\s*"([^"]+)"/);
        if (match && match[1]) revision = revision ?? match[1];
      }
    }
  }
  return { readCalls, editCalls, askCalls, revision };
}

type Scenario = "explicit" | "confirm";

let activeScenario: Scenario = "explicit";

function decideResponse(body: string): MockResponse {
  const parsed = parseBody(body);
  if (!parsed) return { text: "收到。" };
  // 非主对话调用（标题生成等）没有工具清单：直接给纯文本，不参与脚本状态机。
  if (!Array.isArray(parsed.tools) || parsed.tools.length === 0) {
    return { text: "整篇重写测试" };
  }
  const state = collectConversationState(parsed);
  if (state.readCalls === 0) {
    return { toolCalls: [{ name: "read_note", args: { maxChars: 100000 } }] };
  }
  const revision = state.revision ?? "";
  const rewriteCall: ToolCallSpec = {
    name: "edit_note",
    args: { baseRevision: revision, mode: "rewrite", markdown: REWRITTEN_MARKDOWN, summary: "整篇重写" },
  };
  if (state.editCalls === 0) {
    return { toolCalls: [rewriteCall] };
  }
  if (activeScenario === "confirm" && state.askCalls === 0) {
    return {
      toolCalls: [{
        name: "ask_user",
        args: {
          question: "整篇重写会覆盖当前笔记的全部正文，是否确认？",
          options: ["确认，按上述方式重写并覆盖全文", "暂不覆盖，先保留原文"],
          option_mode: "single",
          required: true,
          timeout_mode: "short",
        },
      }],
    };
  }
  if (state.editCalls < (activeScenario === "confirm" ? 2 : 1)) {
    return { toolCalls: [rewriteCall] };
  }
  return {
    text: activeScenario === "confirm" ? "已按你的确认整篇重写并覆盖原笔记。" : "已整篇重写并覆盖原笔记。",
  };
}

function createScriptedOpenAIServer(port: number): Promise<{ server: http.Server; requests: () => MockRequestRecord[] }> {
  return new Promise((resolve) => {
    const requests: MockRequestRecord[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk.toString(); });
      req.on("end", () => {
        requests.push({ body });
        const decision = decideResponse(body);
        if ("toolCalls" in decision) writeToolCallReply(res, decision.toolCalls);
        else writePlainReply(res, decision.text);
      });
    });
    server.listen(port, "127.0.0.1", () => resolve({ server, requests: () => [...requests] }));
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function seedUser(): Promise<void> {
  const userDir = path.join(DATA_ROOT, USER);
  await fse.remove(userDir);
  await fse.remove(path.join(DATA_ROOT, "_knowledge-maps", USER));
  await fse.ensureDir(userDir);

  const defaultConfigPath = path.join(DATA_ROOT, "default", "config.json");
  const config = await fse.readJson(defaultConfigPath) as {
    active_llm: string;
    llms: Record<string, Record<string, unknown>>;
    [key: string]: unknown;
  };
  const llmKey = config.active_llm;
  config.llms[llmKey] = {
    ...config.llms[llmKey],
    name: "mock-llm",
    protocol: "openai",
    provider: "mock",
    base_url: `http://127.0.0.1:${MOCK_PORT}/v1`,
    api_key: "test-key",
    default_model: "mock-model",
    models: [{ model: "mock-model" }],
  };
  delete (config.llms[llmKey] as Record<string, unknown>).thinking_effort;
  config.privacyPolicyAccepted = true;
  await fse.writeJson(path.join(userDir, "config.json"), config, { spaces: 2 });
}

async function createNoteWithUrl(page: Page, title: string) {
  await page.locator('svg g[data-node-id="root"] .node-label').first().click({ button: "right" });
  await page.getByText("新建笔记…", { exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "新建笔记" });
  await dialog.getByRole("textbox").fill(title);
  const [response] = await Promise.all([
    page.waitForResponse((result) =>
      result.request().method() === "POST" && new URL(result.url()).pathname.endsWith("/notes"),
    ),
    dialog.getByRole("button", { name: "创建并打开" }).click(),
  ]);
  expect(response.status()).toBe(201);
  const result = NoteCreateResultSchema.parse(await response.json());
  const mapUrl = new URL(response.url()).pathname.replace(/\/notes$/, "");
  const noteUrl = `${mapUrl}/nodes/${encodeURIComponent(result.nodeId)}/note`;
  await expect(page.getByTestId("note-editor")).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId("note-save-status")).toContainText("已保存", { timeout: 20000 });
  return { mapUrl, noteUrl, result };
}

async function readNoteMarkdown(request: import("@playwright/test").APIRequestContext, noteUrl: string): Promise<string> {
  const response = await request.get(noteUrl);
  expect(response.ok()).toBe(true);
  return NoteSnapshotSchema.parse(await response.json()).markdown;
}

async function sendMessage(page: Page, text: string): Promise<void> {
  const input = page.getByPlaceholder(/输入消息/);
  await expect(input).toBeEditable({ timeout: 15000 });
  await input.fill(text);
  await page.getByLabel("发送消息").click();
  await expect(input).toHaveValue("", { timeout: 5000 }).catch(() => undefined);
}

test.describe("笔记对话：整篇重写授权", () => {
  let mockServer: http.Server;
  let requests: () => MockRequestRecord[];

  test.beforeAll(async () => {
    await seedUser();
    const mock = await createScriptedOpenAIServer(MOCK_PORT);
    mockServer = mock.server;
    requests = mock.requests;
  });

  test.afterAll(async () => {
    await closeServer(mockServer);
    await fse.remove(path.join(DATA_ROOT, USER));
    await fse.remove(path.join(DATA_ROOT, "_knowledge-maps", USER));
  });

  test.beforeEach(async () => {
    await resetViewStateToMap(USER);
  });

  async function prepareNote(page: Page, title: string) {
    await page.route("http://localhost:5173/api/auth/status", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ authenticated: false, authConfigured: false }),
      }),
    );
    await page.goto(`http://localhost:5173/?user=${USER}`);
    await page.locator('svg g[data-node-id="root"] .node-label').first().waitFor({ state: "visible", timeout: 30000 });
    const created = await createNoteWithUrl(page, title);
    const editor = page.getByTestId("note-editor");
    await editor.locator('[contenteditable="true"]').first().click();
    await page.keyboard.insertText(ORIGINAL_TEXT);
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByTestId("note-save-status")).toContainText("已保存", { timeout: 20000 });
    await expect(page.getByTestId("current-context-row-note")).toContainText(title, { timeout: 15000 });
    return created;
  }

  test("用户原文明确要求覆盖原文时，edit_note(rewrite) 一次成功", async ({ page, request }) => {
    test.setTimeout(120_000);
    activeScenario = "explicit";
    const title = `整篇重写原文授权${randomUUID().slice(0, 6)}`;
    const { mapUrl, noteUrl, result } = await prepareNote(page, title);
    try {
      await expect.poll(async () => await readNoteMarkdown(request, noteUrl)).toContain(ORIGINAL_TEXT);

      await sendMessage(
        page,
        "整个当前的笔记好像很多都是总结的、追加的，缺少总体的逻辑结构。你读完整篇笔记，按照逻辑顺序把内容再组织一下，去掉重复的内容，注意不要丢失公式和图片。你组织一下直接覆盖到原来文档吧。",
      );

      await expect(page.getByText("已整篇重写并覆盖原笔记。").last()).toBeVisible({ timeout: 30000 });
      expect(await readNoteMarkdown(request, noteUrl)).toBe(REWRITTEN_MARKDOWN);
    } finally {
      await request.post(`${mapUrl}/nodes/batch-delete`, { data: { node_ids: [result.nodeId] } }).catch(() => undefined);
    }
  });

  test("表述不明确时，AskUser 点确认整篇重写后同轮重试成功", async ({ page, request }) => {
    test.setTimeout(120_000);
    activeScenario = "confirm";
    const title = `整篇重写确认授权${randomUUID().slice(0, 6)}`;
    const { mapUrl, noteUrl, result } = await prepareNote(page, title);
    try {
      await expect.poll(async () => await readNoteMarkdown(request, noteUrl)).toContain(ORIGINAL_TEXT);

      await sendMessage(page, "帮我优化一下这篇笔记的结构和表达。");

      const askCard = page.locator('div[role="group"][aria-labelledby^="ask-"]');
      await expect(askCard).toBeVisible({ timeout: 30000 });
      await askCard.getByText("确认，按上述方式重写并覆盖全文", { exact: true }).click();
      await askCard.getByRole("button", { name: "提交" }).click();

      await expect(page.getByText("已按你的确认整篇重写并覆盖原笔记。").last()).toBeVisible({ timeout: 30000 });
      expect(await readNoteMarkdown(request, noteUrl)).toBe(REWRITTEN_MARKDOWN);
      expect(requests().length).toBeGreaterThan(0);
    } finally {
      await request.post(`${mapUrl}/nodes/batch-delete`, { data: { node_ids: [result.nodeId] } }).catch(() => undefined);
    }
  });
});
