import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  buildModelMetadataIndex,
  lookupModelMetadata,
  matchModelMetadata,
  resetModelMetadataCache,
} from "./model-metadata.js";

const catalogFixture = {
  "opencode-go": {
    id: "opencode-go",
    api: "https://opencode.ai/inference/go/openai/v1",
    models: {
      "deepseek-v4.1-flash": {
        id: "deepseek-v4.1-flash",
        limit: { context: 1000000, output: 384000 },
        attachment: true,
        modalities: { input: ["text", "image"], output: ["text"] },
      },
      "glm-5.3": {
        id: "glm-5.3",
        limit: { context: 1000000, output: 131072 },
        attachment: false,
        modalities: { input: ["text"], output: ["text"] },
      },
    },
  },
  novita: {
    id: "novita",
    api: "https://api.novita.ai/v3/openai",
    models: {
      "deepseek/deepseek-v4.1-flash": {
        id: "deepseek/deepseek-v4.1-flash",
        limit: { context: 1048576, output: 393216 },
        modalities: { input: ["text", "image"], output: ["text"] },
      },
      "broken": {
        id: "broken",
        limit: { context: 1048576, output: 1048576 },
        attachment: false,
      },
    },
  },
};

const entries = buildModelMetadataIndex(catalogFixture);

describe("buildModelMetadataIndex / matchModelMetadata", () => {
  it("按模型 ID 精确匹配并返回上下文、输出与图片能力", () => {
    const metadata = matchModelMetadata(entries, { model: "deepseek-v4.1-flash", provider: "opencode-go" });
    assert.deepEqual(metadata, { context_window_tokens: 1000000, max_tokens: 384000, vision: true });
  });

  it("忽略大小写、models/ 前缀与 provider/ 前缀", () => {
    assert.equal(matchModelMetadata(entries, { model: "DeepSeek-V4.1-Flash" })?.max_tokens, 384000);
    assert.equal(matchModelMetadata(entries, { model: "models/deepseek-v4.1-flash" })?.context_window_tokens, 1000000);
    const viaSlash = matchModelMetadata(entries, { model: "deepseek/deepseek-v4.1-flash" });
    assert.ok(viaSlash?.max_tokens === 384000 || viaSlash?.max_tokens === 393216);
  });

  it("同名模型跨 provider 时优先匹配 base_url 主机对应的 provider", () => {
    const metadata = matchModelMetadata(entries, {
      model: "deepseek/deepseek-v4.1-flash",
      base_url: "https://opencode.ai/zen/go/v1",
    });
    assert.equal(metadata?.max_tokens, 384000);
  });

  it("output 不小于 context 的脏数据会被丢弃，图片能力依据 modalities 判断", () => {
    const metadata = matchModelMetadata(entries, { model: "broken" });
    assert.deepEqual(metadata, { context_window_tokens: 1048576, vision: false });
  });

  it("Google 协议输出上限超过 65536 时收窄到 65536", () => {
    const metadata = matchModelMetadata(entries, { model: "deepseek-v4.1-flash", protocol: "google" });
    assert.equal(metadata?.max_tokens, 65536);
  });

  it("匹配不到或目录畸形时返回 null，不抛错", () => {
    assert.equal(matchModelMetadata(entries, { model: "muse-ember-1.1" }), null);
    assert.equal(matchModelMetadata(entries, { model: "" }), null);
    assert.equal(matchModelMetadata(buildModelMetadataIndex(null), { model: "x" }), null);
    assert.equal(matchModelMetadata(buildModelMetadataIndex({ p: { models: { x: null } } }), { model: "x" }), null);
  });
});

describe("lookupModelMetadata", () => {
  beforeEach(() => resetModelMetadataCache());

  it("网络失败、非 2xx、非法 JSON 都返回 null 而不是抛错", async () => {
    const failingFetch = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    assert.equal(await lookupModelMetadata({ model: "deepseek-v4.1-flash" }, { fetchFn: failingFetch }), null);

    resetModelMetadataCache();
    const http500 = (async () => new Response("oops", { status: 500 })) as unknown as typeof fetch;
    assert.equal(await lookupModelMetadata({ model: "deepseek-v4.1-flash" }, { fetchFn: http500 }), null);

    resetModelMetadataCache();
    const badJson = (async () => new Response("not json", { status: 200 })) as unknown as typeof fetch;
    assert.equal(await lookupModelMetadata({ model: "deepseek-v4.1-flash" }, { fetchFn: badJson }), null);
  });

  it("成功获取后缓存目录，TTL 内重复查询不再请求网络", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return new Response(JSON.stringify(catalogFixture), { status: 200 });
    }) as unknown as typeof fetch;
    let now = 1_000_000;
    const deps = { fetchFn, now: () => now };

    const first = await lookupModelMetadata({ model: "deepseek-v4.1-flash", provider: "opencode-go" }, deps);
    const second = await lookupModelMetadata({ model: "glm-5.3" }, deps);
    assert.equal(first?.max_tokens, 384000);
    assert.deepEqual(second, { context_window_tokens: 1000000, max_tokens: 131072, vision: false });
    assert.equal(calls, 1);

    now += 7 * 60 * 60 * 1000;
    await lookupModelMetadata({ model: "deepseek-v4.1-flash" }, deps);
    assert.equal(calls, 2);
  });

  it("失败结果在短 TTL 内不再重复请求网络", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return new Response("oops", { status: 500 });
    }) as unknown as typeof fetch;
    let now = 1_000_000;
    const deps = { fetchFn, now: () => now };

    await lookupModelMetadata({ model: "deepseek-v4.1-flash" }, deps);
    await lookupModelMetadata({ model: "deepseek-v4.1-flash" }, deps);
    assert.equal(calls, 1);
    now += 6 * 60 * 1000;
    await lookupModelMetadata({ model: "deepseek-v4.1-flash" }, deps);
    assert.equal(calls, 2);
  });
});
