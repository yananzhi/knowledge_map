import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import { createHash } from "node:crypto";
import { ChatService } from "./chat-service.js";
import { createMockModel } from "../agents/mock-llm.js";
import { hashAssembly } from "../agents/assembly-hash.js";
import { jsonSchema } from "ai";

const TEST_DIR = path.join(process.cwd(), "data-test-chat-assembly");

const LLM = {
  provider: "mock",
  model: "mock-model",
  api_key: "test-key",
  base_url: "http://localhost:1234/v1",
};

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

describe("chat-service assembly snapshot (M1 canary)", () => {
  let service: ChatService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new ChatService(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("快照确定且反映输入：同内容两次调用 hash 一致，system 可溯源", async () => {
    const seen: Record<string, unknown>[] = [];
    const mk = () => createMockModel({
      text: "hi",
      onCallOptions: (options) => seen.push(options),
    });
    const tools = {
      my_tool: {
        description: "does things",
        inputSchema: jsonSchema({ type: "object" as const, properties: {} }),
        execute: async () => ({ success: true as const, result: "ok", display: "ok" }),
      },
    };
    const r1 = await service.chatStream("user1", "你好", LLM as never, "SYSTEM-V1", tools as never, mk() as never);
    await r1.result.text;
    const r2 = await service.chatStream("user1", "你好", LLM as never, "SYSTEM-V1", tools as never, mk() as never);
    await r2.result.text;

    // ts 不同但内容相同的两次调用：快照一致（ts 剔除生效）。
    assert.deepEqual(r1.assemblyHash, r2.assemblyHash);
    // 快照真实反映输入（非定值）：systemHash 即 sha256("SYSTEM-V1")。
    assert.equal(r1.assemblyHash.systemHash, sha256("SYSTEM-V1"));
    assert.equal(r1.assemblyHash.systemHash.length, 64);
    assert.equal(r1.assemblyHash.prefixHash.length, 64);
    // 模型实际收到的 prompt 含我们的 system（接线把字节送到了模型）。
    assert.equal(seen.length, 2);
    assert.ok(JSON.stringify(seen[0]).includes("SYSTEM-V1"));
  });

  it("无工具调用时 toolsHash 为空集定值", async () => {
    const mock = createMockModel({ text: "hi" });
    const { assemblyHash } = await service.chatStream(
      "user1",
      "你好",
      LLM as never,
      "SYSTEM-V1",
      undefined,
      mock as never,
    );
    const empty = hashAssembly({ system: "SYSTEM-V1", tools: undefined, messages: [] });
    assert.equal(assemblyHash.toolsHash, empty.toolsHash);
  });

  it("P0-3 剥图：vision=false 剥离历史图片 + 占位告知；本轮新图仍拒收", async () => {
    await service.createSession("user1");
    await service.appendMessage("user1", (await service.readIndex("user1")).active_session_id!, {
      role: "user",
      content: "看这张图",
      ts: new Date().toISOString(),
      images: [{ id: "att_missing", mediaType: "image/png", bytes: 10 }],
    });
    const mock = createMockModel({ text: "ok" });
    const stripped = await service.chatStream(
      "user1", "继续", { ...LLM, vision: false } as never, undefined, undefined, mock as never,
    );
    await stripped.result.text;
    const hist = stripped.messages[0]!;
    assert.equal(typeof hist.content, "string");
    assert.ok((hist.content as string).includes("已忽略 1 张历史图片"));
    // vision 未声明（老配置）→ 不剥离（数组 content，尝试组 image part）
    const mock2 = createMockModel({ text: "ok" });
    const kept = await service.chatStream(
      "user1", "继续", LLM as never, undefined, undefined, mock2 as never,
    );
    await kept.result.text;
    assert.equal(Array.isArray(kept.messages[0]!.content), true);
    // 本轮新图 + vision=false → 拒收（与剥图正交）
    const mock3 = createMockModel({ text: "ok" });
    await assert.rejects(
      () => service.chatStream(
        "user1", "带图", { ...LLM, vision: false } as never, undefined, undefined, mock3 as never,
        undefined, undefined, undefined, undefined, undefined, undefined,
        [{ meta: { id: "att_new", mediaType: "image/png", bytes: 4 }, data: Buffer.from([1, 2, 3, 4]) }],
      ),
      /未开启图片支持/,
    );
  });
});
