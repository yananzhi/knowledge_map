import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3GenerateResult,
} from "@ai-sdk/provider";
import { injectProviderOptions, KW_PROVIDER_OPTIONS_BRAND } from "./provider-options-decorator.js";

/** 记录调用入参的最小 fake model。 */
function makeFakeModel(overrides?: Partial<LanguageModelV3>): LanguageModelV3 & {
  capturedStreamOptions: LanguageModelV3CallOptions[];
  capturedGenerateOptions: LanguageModelV3CallOptions[];
  streamMarker: string;
} {
  const capturedStreamOptions: LanguageModelV3CallOptions[] = [];
  const capturedGenerateOptions: LanguageModelV3CallOptions[] = [];
  return {
    specificationVersion: "v3",
    provider: "fake-provider",
    modelId: "fake-model",
    supportedUrls: {},
    capturedStreamOptions,
    capturedGenerateOptions,
    streamMarker: "stream-result-marker",
    async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
      capturedGenerateOptions.push(options);
      return { content: [{ type: "text", text: "ok" }], finishReason: { unified: "stop", raw: undefined }, usage: undefined, warnings: [] };
    },
    async doStream(options: LanguageModelV3CallOptions) {
      capturedStreamOptions.push(options);
      return { stream: new ReadableStream(), request: { body: { marker: "req-body" } } };
    },
    ...overrides,
  } as LanguageModelV3 & {
    capturedStreamOptions: LanguageModelV3CallOptions[];
    capturedGenerateOptions: LanguageModelV3CallOptions[];
    streamMarker: string;
  };
}

const MIN_OPTIONS = (providerOptions?: LanguageModelV3CallOptions["providerOptions"]): LanguageModelV3CallOptions =>
  ({ prompt: [], providerOptions }) as unknown as LanguageModelV3CallOptions;

describe("injectProviderOptions decorator", () => {
  it("store=false 时 doStream 收到 providerOptions.openai.store=false", async () => {
    const inner = makeFakeModel();
    const decorated = injectProviderOptions(inner, { openai: { store: false } });

    await decorated.doStream(MIN_OPTIONS());

    assert.equal(inner.capturedStreamOptions.length, 1);
    const po = inner.capturedStreamOptions[0].providerOptions as Record<string, Record<string, unknown>>;
    assert.equal(po?.openai?.store, false);
  });

  it("doGenerate 同样注入", async () => {
    const inner = makeFakeModel();
    const decorated = injectProviderOptions(inner, { openai: { store: false } });

    await decorated.doGenerate(MIN_OPTIONS());

    const po = inner.capturedGenerateOptions[0].providerOptions as Record<string, Record<string, unknown>>;
    assert.equal(po?.openai?.store, false);
  });

  it("已有其他协议 key 时合并保留(anthropic.thinking 不丢失)", async () => {
    const inner = makeFakeModel();
    const decorated = injectProviderOptions(inner, { openai: { store: false } });
    const existing = {
      anthropic: { thinking: { type: "disabled" } },
      google: { thinking: { type: "enabled", budgetTokens: 100 } },
    };

    await decorated.doStream(
      MIN_OPTIONS(existing as unknown as LanguageModelV3CallOptions["providerOptions"]),
    );

    const po = inner.capturedStreamOptions[0].providerOptions as Record<string, Record<string, unknown>>;
    assert.deepEqual(po.anthropic, { thinking: { type: "disabled" } });
    assert.equal((po.google?.thinking as Record<string, unknown>)?.budgetTokens, 100);
    assert.equal(po.openai?.store, false);
  });

  it("已有 openai.store 时不覆盖(补缺不抢权)", async () => {
    const inner = makeFakeModel();
    const decorated = injectProviderOptions(inner, { openai: { store: false } });

    await decorated.doStream(
      MIN_OPTIONS({ openai: { store: true } } as unknown as LanguageModelV3CallOptions["providerOptions"]),
    );

    const po = inner.capturedStreamOptions[0].providerOptions as Record<string, Record<string, unknown>>;
    assert.equal(po.openai?.store, true);
  });

  it("不 mutate 调用方的 options/providerOptions 对象", async () => {
    const inner = makeFakeModel();
    const decorated = injectProviderOptions(inner, { openai: { store: false } });
    const existing = { anthropic: { thinking: { type: "disabled" } } };

    await decorated.doStream(
      MIN_OPTIONS(JSON.parse(JSON.stringify(existing)) as unknown as LanguageModelV3CallOptions["providerOptions"]),
    );

    assert.equal(Object.keys(existing).length, 1);
    assert.equal(existing.openai, undefined);
  });

  it("属性只读透传(modelId/provider/specificationVersion/supportedUrls)", () => {
    const inner = makeFakeModel();
    const decorated = injectProviderOptions(inner, { openai: { store: false } });

    assert.equal(decorated.modelId, "fake-model");
    assert.equal(decorated.provider, "fake-provider");
    assert.equal(decorated.specificationVersion, "v3");
    assert.deepEqual(decorated.supportedUrls, {});
    assert.equal((decorated as unknown as Record<string, unknown>)[KW_PROVIDER_OPTIONS_BRAND], true);
  });

  it("doStream 返回值原样透传(stream 与 request.body)", async () => {
    const inner = makeFakeModel();
    const decorated = injectProviderOptions(inner, { openai: { store: false } });

    const result = await decorated.doStream(MIN_OPTIONS());
    const typed = result as unknown as { stream: ReadableStream; request?: { body?: unknown } };

    assert.ok(typed.stream instanceof ReadableStream);
    assert.deepEqual(typed.request?.body, { marker: "req-body" });
  });

  it("同一装饰器实例多次调用每次都注入(无状态)", async () => {
    const inner = makeFakeModel();
    const decorated = injectProviderOptions(inner, { openai: { store: false } });

    await decorated.doStream(MIN_OPTIONS());
    await decorated.doStream(MIN_OPTIONS());

    assert.equal(inner.capturedStreamOptions.length, 2);
    for (const opts of inner.capturedStreamOptions) {
      const po = opts.providerOptions as Record<string, Record<string, unknown>>;
      assert.equal(po.openai?.store, false);
    }
  });

  it("包装真实 @ai-sdk/openai class 实例时 provider 属性不丢失", async () => {
    // SDK model 的部分字段不是实例自有可枚举属性，{...inner} spread 会丢 provider。
    const { createOpenAI } = await import("@ai-sdk/openai");
    const provider = createOpenAI({ apiKey: "test-key", baseURL: "https://invalid.test/v1" });
    const realModel = provider.responses("gpt-test");
    const decorated = injectProviderOptions(realModel, { openai: { store: false } });

    assert.equal(decorated.modelId, "gpt-test");
    assert.equal(decorated.provider, realModel.provider);
    assert.equal(decorated.specificationVersion, realModel.specificationVersion);
    assert.deepEqual(decorated.supportedUrls, realModel.supportedUrls);
  });
});
