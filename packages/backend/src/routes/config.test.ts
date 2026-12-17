import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { maskApiKey } from "../agents/path-guard.js";

describe("maskApiKey", () => {
  it("should mask long API key showing only last 4 chars", () => {
    assert.equal(maskApiKey("sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaFAKE_KEY_FOR_TEST"), "****TEST");
  });

  it("should mask 5-char key showing last 4", () => {
    assert.equal(maskApiKey("abcde"), "****bcde");
  });

  it("should mask 4-char key completely", () => {
    assert.equal(maskApiKey("abcd"), "****");
  });

  it("should mask empty string", () => {
    assert.equal(maskApiKey(""), "****");
  });
});

describe("config route API key masking", () => {
  // Test the maskConfigResponse logic inline
  function maskConfigResponse(raw: Record<string, unknown>): Record<string, unknown> {
    if (!raw || typeof raw !== "object") return raw;
    const result = { ...raw };
    if (result.llms && typeof result.llms === "object") {
      const llms: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(result.llms as Record<string, unknown>)) {
        if (val && typeof val === "object") {
          const entry = { ...(val as Record<string, unknown>) };
          if (typeof entry.api_key === "string") {
            entry.api_key = maskApiKey(entry.api_key);
          }
          llms[key] = entry;
        }
      }
      result.llms = llms;
    }
    return result;
  }

  it("should mask api_key in llms record", () => {
    const raw = {
      llms: {
        myconf: {
          protocol: "openai",
          provider: "dp",
          model: "GLM-5.1",
          api_key: "sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaFAKE_KEY_FOR_TEST",
          base_url: "https://www.huolilink.com",
        },
      },
    };
    const masked = maskConfigResponse(raw);
    const llms = masked.llms as Record<string, unknown>;
    const entry = llms.myconf as Record<string, unknown>;
    assert.equal(entry.api_key, "****TEST");
    assert.equal(entry.model, "GLM-5.1"); // other fields unchanged
  });

  it("should handle config without llms", () => {
    const raw = {};
    const masked = maskConfigResponse(raw);
    assert.equal(masked.llms, undefined);
  });

  it("should handle llms entry without api_key", () => {
    const raw = { llms: { myconf: { model: "test" } } };
    const masked = maskConfigResponse(raw);
    const llms = masked.llms as Record<string, unknown>;
    const entry = llms.myconf as Record<string, unknown>;
    assert.equal(entry.model, "test");
    assert.equal(entry.api_key, undefined);
  });
});
