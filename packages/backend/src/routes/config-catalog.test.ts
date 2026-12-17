import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildLlmCatalogResponse } from "./config.js";
import { UserConfigSchema } from "@knowledge-world/shared";

describe("buildLlmCatalogResponse (P0-3)", () => {
  it("catalog 模型带档位，非 catalog/非 openai 系 levels 为空；永不含 api_key", () => {
    const cfg = UserConfigSchema.parse({
      active_llm: "ds",
      llms: {
        ds: {
          protocol: "openai", provider: "opengo", model: "deepseek-v4.1-flash",
          api_key: "sk-SECRET", base_url: "https://x/v1", vision: true, thinking_effort: "high",
        },
        old: {
          protocol: "openai", provider: "d", model: "deepseek-chat",
          api_key: "sk-SECRET2", base_url: "https://x/v1",
        },
        glm: {
          protocol: "anthropic", provider: "h", model: "GLM-5.1",
          api_key: "sk-SECRET3", base_url: "https://y",
        },
      },
    });
    const out = buildLlmCatalogResponse(cfg);
    assert.equal(out.active_llm, "ds");
    assert.equal(JSON.stringify(out).includes("SECRET"), false);
    const ds = out.models.find((m) => m.name === "ds")!;
    assert.deepEqual(ds.responses_levels, []);
    const gptCfg = UserConfigSchema.parse({
      llms: {
        g: {
          protocol: "openai-responses", provider: "h", model: "gpt-6.2-sol",
          api_key: "sk-X", base_url: "https://y",
        },
      },
    });
    const gptOut = buildLlmCatalogResponse(gptCfg);
    assert.deepEqual(gptOut.models[0].levels, ["off", "minimal", "low", "medium", "high", "xhigh"]);
    assert.deepEqual(gptOut.models[0].responses_levels, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(ds.levels, ["off", "minimal", "low", "medium", "high", "xhigh"]);
    assert.equal(ds.default_level, "low");
    assert.equal(ds.vision, true);
    assert.equal(ds.thinking_effort, "high");
    assert.equal(ds.is_active, true);
    assert.equal(out.models.find((m) => m.name === "old")!.levels.length, 0);
    assert.equal(out.models.find((m) => m.name === "glm")!.levels.length, 0);
  });
});
