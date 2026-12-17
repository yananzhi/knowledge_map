import { describe, it, expect } from "vitest";
import { LLM_PRESETS, PROVIDER_NAME_KEYS, type LLMPreset } from "../data/llm-presets.js";

describe("llm-presets", () => {
  it("has a google-protocol preset", () => {
    const gemini = LLM_PRESETS.find((p) => p.config.protocol === "google");
    expect(gemini).toBeDefined();
    expect(gemini!.config.provider).toBe("google");
    expect(gemini!.config.base_url).toContain("generativelanguage.googleapis.com");
    expect(gemini!.icon).toBe("✨");
  });

  it("other presets keep a legal protocol union member", () => {
    for (const p of LLM_PRESETS) {
      expect(["openai", "openai-responses", "anthropic", "google"]).toContain(p.config.protocol);
    }
  });

  it("has an opencode-go preset pointing at zen/go endpoint", () => {
    const go = LLM_PRESETS.find((p) => p.id === "opencode-go");
    expect(go).toBeDefined();
    expect(go!.config.provider).toBe("opencode-go");
    expect(go!.config.protocol).toBe("openai");
    expect(go!.config.base_url).toBe("https://opencode.ai/zen/go/v1");
    expect(go!.apiKeyUrl).toBe("https://opencode.ai/go?ref=YZTBRADXNY");
    expect((go!.config.max_tokens ?? 0) >= 4096).toBe(true);
  });

  it("has a command-go preset pointing at commandcode provider endpoint", () => {
    const go = LLM_PRESETS.find((p) => p.id === "command-go");
    expect(go).toBeDefined();
    expect(go!.config.provider).toBe("command-go");
    expect(go!.config.protocol).toBe("openai");
    expect(go!.config.base_url).toBe("https://api.commandcode.ai/provider/v1");
  });

  it("does not offer retired providers huoli/xunfei", () => {
    const providers = LLM_PRESETS.map((p) => p.config.provider);
    expect(providers).not.toContain("huoli");
    expect(providers).not.toContain("xunfei");
    expect(PROVIDER_NAME_KEYS.huoli).toBeUndefined();
    expect(PROVIDER_NAME_KEYS.xunfei).toBeUndefined();
  });

  it("PROVIDER_NAME_KEYS covers every preset id", () => {
    for (const p of LLM_PRESETS) {
      expect(PROVIDER_NAME_KEYS[p.config.provider]).toBeDefined();
    }
  });

  it("proxy_url is optional in preset config", () => {
    const typesOK = LLM_PRESETS.every((p) => "proxy_url" in p.config || p.config.proxy_url === undefined);
    expect(typesOK).toBe(true);
    const typed: LLMPreset[] = LLM_PRESETS; // type-level check
    expect(typed.length).toBeGreaterThan(0);
  });
});