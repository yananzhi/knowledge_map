import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { BackendLLMConfig } from "./llm-config.js";

// 双模式一致性守卫：desktop 模式（Electron）走同一套 shared schema，
// protocol union 必须包含 openai-responses，否则 shared 放宽 schema 后
// 本文件通不过 tsc（编译期报错），且运行时赋值也必须能被接受。
describe("BackendLLMConfig protocol union", () => {
  it("accepts openai-responses protocol (must not lag behind shared schema)", () => {
    const config: BackendLLMConfig = {
      protocol: "openai-responses",
      provider: "muse",
      model: "muse-spark-1.2-contributor",
      api_key: "sk-key",
      base_url: "https://opencode.ai/zen/go/v1",
    };
    assert.equal(config.protocol, "openai-responses");
  });
});