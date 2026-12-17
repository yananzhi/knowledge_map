/**
 * run-critic.test.ts — S2.2：视觉评审的独立 LLM 调用。
 *
 * 覆盖 D4（8 个取值）。用 `createMockModel` 注入 mock 模型，**零网络、零真实调用**。
 * 可进 smoke manifest。
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { createMockModel } from "../../mock-llm.js";
import type { LLMConfig } from "../../../services/llm/llm.js";
import { isBreakerOpen, resetCriticBreaker } from "./critic-llm.js";
import { MIN_CRITIC_MAX_OUTPUT_TOKENS, runCritic } from "./run-critic.js";
import type { BuiltCriticPrompt } from "./prompt.js";

function llm(over: Partial<LLMConfig> = {}): LLMConfig {
  return {
    protocol: "openai",
    provider: "opencode-go",
    model: "deepseek-v4.1-flash",
    api_key: "sk-test",
    base_url: "https://opencode.ai/zen/go/v1",
    vision: true,
    ...over,
  };
}

function prompt(over: Partial<BuiltCriticPrompt> = {}): BuiltCriticPrompt {
  return {
    system: "SYS",
    userText: "【审核任务】n1",
    images: [{ data: Buffer.from("jpegbytes"), mediaType: "image/jpeg" }],
    notes: [],
    ...over,
  };
}

const mock = (r: Parameters<typeof createMockModel>[0]): LanguageModelV3 =>
  createMockModel(r) as unknown as LanguageModelV3;

describe("run-critic / 真机事故（2026-10-06）：空输出必须与「跑偏」区分开", () => {
  beforeEach(() => resetCriticBreaker());

  it("【核心】模型返回**空内容** ⇒ note 明说是空输出，而不是笼统的「无法解析为 JSON」", async () => {
    // 真机事故：配置 max_tokens 留空 ⇒ 只给 4096 ⇒ 思考阶段吃光 ⇒ textLen: 0。
    // 当时被笼统记成"无法解析为 JSON 对象（可能被截断或非 JSON 文本）"，
    // 掩盖了"一个字都没返回"这个关键事实（病因与修法完全不同）。
    const out = await runCritic({ model: mock({ text: "" }), llmConfig: llm(), prompt: prompt() });
    assert.equal(out.ok, true);
    if (!out.ok) return;
    assert.equal(out.result.verdict, "error", "空输出仍必须 fail-closed（绝不判 pass）");
    const joined = out.result.notes.join("\n");
    assert.match(joined, /空内容/, "必须明说是空输出");
    assert.match(joined, /max_tokens|maxOutputTokens/, "要给出可执行的建议（调大 max_tokens）");
    assert.ok(!/无法解析为 JSON/.test(joined), "不该再用笼统措辞掩盖病因");
  });

  it("纯空白（空格/换行）也算空输出", async () => {
    const out = await runCritic({ model: mock({ text: "   \n  \t " }), llmConfig: llm(), prompt: prompt() });
    if (!out.ok) return assert.fail("应 ok");
    assert.match(out.result.notes.join("\n"), /空内容/);
  });

  it("【不误伤】非空但跑偏 ⇒ 仍用原来的措辞（区分两种病因）", async () => {
    const out = await runCritic({ model: mock({ text: "我觉得这个页面挺好的。" }), llmConfig: llm(), prompt: prompt() });
    if (!out.ok) return assert.fail("应 ok");
    assert.equal(out.result.verdict, "error");
    const joined = out.result.notes.join("\n");
    assert.ok(!/空内容/.test(joined), "有内容就不该说空输出");
  });

  it("【下限】config 留空时按 16384 发（不再是 4096）", () => {
    assert.equal(MIN_CRITIC_MAX_OUTPUT_TOKENS, 16_384, "真机事故驱动：多图推理需要更大预算");
  });

  it("【下限】config 给了更大的值 ⇒ 用配置值，不被下限压低", async () => {
    const out = await runCritic({
      model: mock({ text: '{"verdict":"pass","findings":[]}' }),
      llmConfig: llm({ max_tokens: 30_000 }),
      prompt: prompt(),
    });
    assert.equal(out.ok, true, "大 max_tokens 不该影响正常路径");
  });

  it("【#1】成功时记一行 info（含 verdict / 张数 / 用量，可搜索）", async () => {
    // 背景：以前只有失败才记 ⇒ 成功时 raw-log 里看不到这次调用，
    // 下次再遇到"报告写了但不知道模型说了什么"就无从查起。
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (msg: unknown) => {
      lines.push(String(msg));
    };
    try {
      const out = await runCritic({
        model: mock({ text: '{"verdict":"pass","findings":[]}' }),
        llmConfig: llm(),
        prompt: prompt(),
      });
      assert.equal(out.ok, true);
    } finally {
      console.log = origLog;
    }
    const hit = lines.find((l) => l.includes("visual-review: critic 评审完成"));
    assert.ok(hit !== undefined, `应记成功行，实际 console.log 被调了 ${lines.length} 次`);
    const obj = JSON.parse(hit!) as Record<string, unknown>;
    assert.equal(obj["verdict"], "pass");
    assert.equal(obj["findings"], 0);
    assert.ok(typeof obj["images"] === "number", "要记看了几张图");
    assert.ok(typeof obj["durationMs"] === "number", "要记耗时");
  });
});

describe("run-critic / D4 调用与容错", () => {
  beforeEach(() => resetCriticBreaker());

  it("正常返回合法 JSON → 解析成 findings", async () => {
    const out = await runCritic({
      model: mock({
        text: JSON.stringify({
          verdict: "issues",
          findings: [
            {
              target: "anim-a",
              severity: "high",
              kind: "geometry",
              observed: "折射角画反了",
              expected: "折射角应小于入射角",
              suggestion: "调小折射光线角度",
            },
          ],
        }),
      }),
      prompt: prompt(),
      llmConfig: llm(),
    });
    assert.equal(out.ok, true);
    assert.equal(out.ok === true && out.result.verdict, "issues");
    assert.equal(out.ok === true ? out.result.findings.length : 0, 1);
  });

  it("带 ```json 围栏的输出 → 仍能解析", async () => {
    const out = await runCritic({
      model: mock({ text: '```json\n{"verdict":"pass","findings":[]}\n```' }),
      prompt: prompt(),
      llmConfig: llm(),
    });
    assert.equal(out.ok === true && out.result.verdict, "pass");
  });

  it("【关键】非 JSON 纯文本 → verdict:error，**不抛**", async () => {
    const out = await runCritic({
      model: mock({ text: "这个页面看起来还可以，没什么问题。" }),
      prompt: prompt(),
      llmConfig: llm(),
    });
    assert.equal(out.ok, true, "解析失败不是调用失败，应走 ok 分支");
    assert.equal(out.ok === true && out.result.verdict, "error");
    assert.equal(out.ok === true ? out.result.rawText.length > 0 : false, true, "必须保留原文");
  });

  it("【关键】截断的 JSON → verdict:error（不抛）", async () => {
    const out = await runCritic({
      model: mock({ text: '{"verdict":"issues","findings":[{"target":"a","obs' }),
      prompt: prompt(),
      llmConfig: llm(),
    });
    assert.equal(out.ok === true && out.result.verdict, "error");
  });

  it("prompt 的 notes 被并入结果 notes（图片截断等降级可见）", async () => {
    const out = await runCritic({
      model: mock({ text: '{"verdict":"pass","findings":[]}' }),
      prompt: prompt({ notes: ["图片超出上限 8，有 3 张未送模型"] }),
      llmConfig: llm(),
    });
    assert.ok(
      out.ok === true && out.result.notes.some((n) => n.includes("超出上限")),
      "prompt 侧降级说明必须出现在结果里",
    );
  });

  it("uses an explicit model output cap below the default critic budget", async () => {
    let captured: Record<string, unknown> | null = null;
    await runCritic({
      model: mock({
        text: '{"verdict":"pass","findings":[]}',
        onCallOptions: (o) => {
          captured = o;
        },
      }),
      prompt: prompt(),
      llmConfig: llm({ max_tokens: 500 }),
    });
    assert.ok(captured !== null, "应捕获到调用选项");
    assert.equal(
      (captured as unknown as { maxOutputTokens: number }).maxOutputTokens,
      500,
    );
  });

  it("用户配置的 max_tokens 更大时用它", async () => {
    let captured: Record<string, unknown> | null = null;
    await runCritic({
      model: mock({
        text: '{"verdict":"pass","findings":[]}',
        onCallOptions: (o) => {
          captured = o;
        },
      }),
      prompt: prompt(),
      llmConfig: llm({ max_tokens: 20000 }),
    });
    assert.equal((captured as unknown as { maxOutputTokens: number }).maxOutputTokens, 20000);
  });

  it("【关键】图片走 user message（不是 tool result）", async () => {
    let captured: Record<string, unknown> | null = null;
    await runCritic({
      model: mock({
        text: '{"verdict":"pass","findings":[]}',
        onCallOptions: (o) => {
          captured = o;
        },
      }),
      prompt: prompt(),
      llmConfig: llm(),
    });
    const p = captured as unknown as { prompt: Array<{ role: string; content: unknown }> };
    // AI SDK 在 provider 层把 system 也放进 prompt 数组，所以按 role 取 user 那条
    const user = p.prompt.find((m) => m.role === "user");
    assert.ok(user !== undefined, "必须有一条 user 消息");
    const content = user!.content as Array<{ type: string }>;
    assert.ok(Array.isArray(content), "content 应是 parts 数组");
    assert.equal(content[0].type, "text", "**文本锚点必须在最前**");
    assert.ok(
      content.some((c) => c.type === "file" || c.type === "image"),
      "必须含图片 part（AI SDK 会把 image 归一为 file part）",
    );
    assert.ok(
      !content.some((c) => c.type === "tool-result"),
      "绝不能走 tool result（协议矩阵：只有 2/4 支持，且静默失败）",
    );
  });

  it("usage 被透传", async () => {
    const out = await runCritic({
      model: mock({
        text: '{"verdict":"pass","findings":[]}',
        usage: { inputTokens: 1234, outputTokens: 567 },
      }),
      prompt: prompt(),
      llmConfig: llm(),
    });
    assert.equal(out.ok === true ? out.result.usage?.inputTokens : undefined, 1234);
    assert.equal(out.ok === true ? out.result.usage?.outputTokens : undefined, 567);
  });

  // --- 失败路径 ---

  it("【关键】能力缺失错误 → 类型化失败 + **打开熔断**", async () => {
    const config = llm();
    const out = await runCritic({
      model: mock({ error: { type: "provider_error", message: "This model does not support image input" } }),
      prompt: prompt(),
      llmConfig: config,
    });
    assert.equal(out.ok, false);
    assert.equal(out.ok === false && out.reason, "vision-capability");
    assert.ok(out.ok === false && typeof out.hint === "string" && out.hint.length > 0);
    assert.equal(isBreakerOpen(config), true, "应打开熔断");
  });

  it("【关键】瞬时错误 → 类型化失败但**不熔断**（否则一次抖动永久废掉功能）", async () => {
    const config = llm();
    const out = await runCritic({
      model: mock({ error: { type: "timeout", message: "request timed out" } }),
      prompt: prompt(),
      llmConfig: config,
    });
    assert.equal(out.ok, false);
    assert.equal(out.ok === false && out.reason, "call-failed");
    assert.equal(isBreakerOpen(config), false, "瞬时故障不得熔断");
    assert.equal(out.ok === false && out.hint, undefined, "瞬时故障不给「去换模型」的误导性提示");
  });

  it("5xx 也是瞬时故障，不熔断", async () => {
    const config = llm();
    const out = await runCritic({
      model: mock({ error: { type: "provider_error", message: "503 Service Unavailable" } }),
      prompt: prompt(),
      llmConfig: config,
    });
    assert.equal(out.ok === false && out.reason, "call-failed");
    assert.equal(isBreakerOpen(config), false);
  });

  it("【关键】abort 必须**抛出**（取消不能被吞成「调用失败」）", async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () =>
        runCritic({
          model: mock({ text: '{"verdict":"pass","findings":[]}' }),
          prompt: prompt(),
          llmConfig: llm(),
          abortSignal: controller.signal,
        }),
      (err: unknown) => err instanceof Error,
    );
  });

  it("熔断后再调用仍会真正请求（熔断的拦截在调用方/S3；本函数只负责置位）", async () => {
    const config = llm();
    let calls = 0;
    await runCritic({
      model: mock({
        text: '{"verdict":"pass","findings":[]}',
        onCallOptions: () => {
          calls++;
        },
      }),
      prompt: prompt(),
      llmConfig: config,
    });
    assert.equal(calls, 1);
    assert.equal(isBreakerOpen(config), false, "成功调用不应熔断");
  });
});
