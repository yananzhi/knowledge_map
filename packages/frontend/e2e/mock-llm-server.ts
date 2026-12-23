import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * mock-llm-server.ts — E2E 用本地 Mock LLM（零外网、零 token）。
 *
 * 同时实现两条真实协议端点，供被测后端/AI SDK 按正常协议走：
 * · POST .../chat/completions  → Chat Completions SSE 流（openai 协议）
 * · POST .../responses         → Responses API SSE 流（openai-responses 协议）
 * · GET  .../models            → 模型列表
 *
 * 用途：只验证 UI/路由/持久化等非模型能力的 E2E（如 model-seat-switch），
 * 用本地脚本化响应替代真实模型；确实需要真实模型行为的用例归 KW_E2E_REAL_LLM=1 真机套件。
 */

export interface MockLlmRequest {
  readonly method: string;
  readonly url: string;
  readonly body: string;
}

export interface MockLlmServerOptions {
  /** 固定回复文本，或按请求生成回复。 */
  readonly reply?: string | ((request: MockLlmRequest) => string);
  /** 监听端口；默认 0（OS 分配临时端口）。 */
  readonly port?: number;
}

export interface MockLlmServer {
  readonly baseUrl: string;
  readonly requests: readonly MockLlmRequest[];
  close(): Promise<void>;
}

const DEFAULT_REPLY = "这是 Mock LLM 的回复。";

function parseBody(body: string): Record<string, unknown> | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function handleChatCompletions(
  res: http.ServerResponse,
  model: string,
  reply: string,
  stream: boolean,
): void {
  const now = Math.floor(Date.now() / 1000);
  const id = `chatcmpl-mock-${Date.now()}`;
  if (!stream) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id,
      object: "chat.completion",
      created: now,
      model,
      choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
      usage: { prompt_tokens: 8, completion_tokens: 8, total_tokens: 16 },
    }));
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created: now,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`;
  res.write(chunk({ role: "assistant", content: reply }, null));
  res.write(chunk({}, "stop"));
  res.write("data: [DONE]\n\n");
  res.end();
}

function handleResponses(
  res: http.ServerResponse,
  model: string,
  reply: string,
  stream: boolean,
): void {
  const now = Math.floor(Date.now() / 1000);
  const responseId = `resp_mock_${Date.now()}`;
  const messageId = `msg_mock_${Date.now()}`;
  const outputItem = {
    id: messageId,
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: reply, annotations: [] }],
  };
  const responseObject = {
    id: responseId,
    object: "response",
    created_at: now,
    status: "completed",
    model,
    output: [outputItem],
    usage: {
      input_tokens: 8,
      output_tokens: 8,
      total_tokens: 16,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  };
  if (!stream) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(responseObject));
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  let seq = 0;
  const send = (event: Record<string, unknown>) => {
    const withSeq = { ...event, sequence_number: seq++ };
    res.write(`event: ${String(withSeq.type)}\ndata: ${JSON.stringify(withSeq)}\n\n`);
  };
  send({
    type: "response.created",
    response: { id: responseId, created_at: now, status: "in_progress", model },
  });
  send({
    type: "response.output_item.added",
    output_index: 0,
    item: { id: messageId, type: "message", status: "in_progress", role: "assistant", content: [] },
  });
  send({
    type: "response.output_text.delta",
    item_id: messageId,
    output_index: 0,
    content_index: 0,
    delta: reply,
    logprobs: [],
  });
  send({
    type: "response.output_text.done",
    item_id: messageId,
    output_index: 0,
    content_index: 0,
    text: reply,
    logprobs: [],
  });
  send({ type: "response.output_item.done", output_index: 0, item: outputItem });
  send({ type: "response.completed", response: responseObject });
  res.end();
}

export async function startMockLlmServer(options: MockLlmServerOptions = {}): Promise<MockLlmServer> {
  const requests: MockLlmRequest[] = [];
  const replyOption = options.reply ?? DEFAULT_REPLY;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    req.on("end", () => {
      const method = req.method ?? "GET";
      const url = req.url ?? "/";
      const request: MockLlmRequest = { method, url, body };
      requests.push(request);
      const parsed = parseBody(body);
      const model = typeof parsed?.model === "string" ? parsed.model : "mock-model";
      const reply = typeof replyOption === "function" ? replyOption(request) : replyOption;

      if (method === "GET" && url.split("?")[0]!.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          object: "list",
          data: [
            { id: "deepseek-v4.1-flash", object: "model" },
            { id: "gpt-6.2-sol", object: "model" },
          ],
        }));
        return;
      }
      if (method === "POST" && url.split("?")[0]!.endsWith("/responses")) {
        handleResponses(res, model, reply, parsed?.stream !== false);
        return;
      }
      if (method === "POST" && url.split("?")[0]!.endsWith("/chat/completions")) {
        handleChatCompletions(res, model, reply, parsed?.stream !== false);
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `mock llm: unsupported ${method} ${url}` } }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    }),
  };
}
