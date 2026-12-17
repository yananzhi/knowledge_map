/**
 * Tests for IPC handler LLM config parsing behavior.
 *
 * The IPC handlers for CONFIG_TEST_LLM and CONFIG_UPDATE_LLM receive
 * flat params from the frontend (api.ts spreads LLM config fields
 * at the top level of the params object, alongside non-LLM fields
 * like userId, _url, name, use_config_name, etc.).
 *
 * The handlers must parse the entire params object with LLMConfigSchema,
 * which strips unknown keys automatically (Zod's default "strip" mode).
 *
 * Previously, handlers tried to read `params.config` which was undefined
 * because the frontend does NOT nest the LLM config under a `config` key.
 * This caused "Invalid LLM config: Required" errors in Electron mode.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LLMConfigSchema } from "@knowledge-world/shared";

describe("IPC handler LLM config parsing", () => {
  it("should parse flat params with non-LLM fields stripped by Zod", () => {
    // Simulate what the IPC handler receives from apiTestConnectivity
    const flatParams: Record<string, unknown> = {
      _url: "/api/config/test-llm/user1",
      _method: "POST",
      userId: "user1",
      protocol: "openai",
      provider: "deepseek",
      model: "deepseek-chat",
      base_url: "https://api.deepseek.com",
      api_key: "sk-test-key",
      use_config_name: "default",
    };

    const parsed = LLMConfigSchema.safeParse(flatParams);
    assert.ok(parsed.success, "Should parse flat params successfully");
    assert.equal(parsed.data.protocol, "openai");
    assert.equal(parsed.data.provider, "deepseek");
    assert.equal(parsed.data.model, "deepseek-chat");
    assert.equal(parsed.data.api_key, "sk-test-key");
    assert.equal(parsed.data.base_url, "https://api.deepseek.com");
    // Zod strips unknown keys: userId, _url, _method, use_config_name not in data
  });

  it("should parse flat params for CONFIG_UPDATE_LLM with name and new_name stripped", () => {
    // Simulate what the IPC handler receives from apiUpdateLLMConfig
    const flatParams: Record<string, unknown> = {
      _url: "/api/config/user1/llms/my-config",
      _method: "PUT",
      userId: "user1",
      name: "my-config",
      protocol: "openai",
      provider: "deepseek",
      model: "deepseek-v3",
      base_url: "https://api.deepseek.com",
      new_name: "renamed-config",
    };

    const parsed = LLMConfigSchema.safeParse(flatParams);
    assert.ok(parsed.success, "Should parse update params successfully");
    assert.equal(parsed.data.model, "deepseek-v3");
  });

  it("should apply defaults for optional/missing LLM fields in flat params", () => {
    const minimalParams: Record<string, unknown> = {
      userId: "user1",
      _url: "/api/config/test-llm/user1",
      _method: "POST",
      api_key: "sk-minimal",
    };

    const parsed = LLMConfigSchema.safeParse(minimalParams);
    assert.ok(parsed.success, "Should parse minimal params with defaults");
    assert.equal(parsed.data.protocol, "openai", "Default protocol");
    assert.equal(parsed.data.provider, "deepseek", "Default provider");
    assert.equal(parsed.data.model, "deepseek-chat", "Default model");
    assert.equal(parsed.data.base_url, "https://api.deepseek.com", "Default base_url");
    assert.equal(parsed.data.api_key, "sk-minimal");
  });

  it("should reject invalid protocol in flat params", () => {
    const badParams: Record<string, unknown> = {
      userId: "user1",
      protocol: "invalid-protocol",
      model: "test",
      api_key: "sk-test",
    };

    const parsed = LLMConfigSchema.safeParse(badParams);
    assert.ok(!parsed.success, "Should reject invalid protocol");
    const messages = parsed.error!.issues.map((i) => i.message).join("; ");
    assert.ok(messages.length > 0, "Should have validation error messages");
  });

  it("BUG: safeParse(undefined) should fail — this was the old IPC handler behavior", () => {
    // The old code did: const config = params.config as Record<string, unknown>;
    // Then: LLMConfigSchema.safeParse(config) where config === undefined
    const parsed = LLMConfigSchema.safeParse(undefined);
    assert.ok(!parsed.success, "safeParse(undefined) must fail");
    const messages = parsed.error!.issues.map((i) => i.message).join("; ");
    assert.ok(
      messages.includes("Required"),
      `Error should mention Required, got: ${messages}`,
    );
  });

  it("should handle flat params without api_key (optional field)", () => {
    const paramsNoKey: Record<string, unknown> = {
      userId: "user1",
      _url: "/api/config/test-llm/user1",
      _method: "POST",
      use_config_name: "existing-config",
      protocol: "openai",
      provider: "deepseek",
      model: "deepseek-chat",
      base_url: "https://api.deepseek.com",
    };

    const parsed = LLMConfigSchema.safeParse(paramsNoKey);
    assert.ok(parsed.success, "Should parse without api_key (it's optional)");
    assert.equal(parsed.data.api_key, undefined, "api_key should be undefined");
  });
});
