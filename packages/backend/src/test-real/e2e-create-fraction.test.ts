import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import dotenv from "dotenv";
import { TestContext, createTestDir, cleanupTestDir } from "../agents/test-context.js";
import { findEvent, getToolCallResults } from "../agents/sse-helpers.js";
import { executeAgentFlow, type AgentFlowInput, type SSEEvent } from "../agents/agent-flow.js";
import { getDirname } from "../test-cases/_runner/path-helpers.js";

// Load .env from monorepo root
const __dirname = getDirname(import.meta.url);
const monorepoRoot = path.resolve(__dirname, "../../..");
dotenv.config({ path: path.join(monorepoRoot, ".env") });

const LLM_PROTOCOL = (process.env.LLM_PROTOCOL || "openai") as "openai" | "anthropic";
const LLM_PROVIDER = process.env.LLM_PROVIDER || "deepseek";
const LLM_MODEL = process.env.LLM_MODEL || "deepseek-v4-flash";
const LLM_API_KEY = process.env.LLM_API_KEY || "";
const LLM_BASE_URL = process.env.LLM_BASE_URL || "https://api.deepseek.com";

function resolveLLMConfig() {
  if (!LLM_API_KEY || LLM_API_KEY.length <= 10) {
    throw new Error(
      "Real LLM tests require LLM_API_KEY. " +
      "Set it in .env or environment: LLM_API_KEY=sk-xxx LLM_BASE_URL=https://api.deepseek.com"
    );
  }
  return {
    protocol: LLM_PROTOCOL,
    provider: LLM_PROVIDER,
    model: LLM_MODEL,
    apiKey: LLM_API_KEY,
    baseUrl: LLM_BASE_URL,
  };
}

describe("E2E: Add fraction node via real LLM", () => {
  let ctx: TestContext;
  let testDir: string;
  let llmConfig: ReturnType<typeof resolveLLMConfig> | undefined;

  beforeEach(async () => {
    try {
      llmConfig = resolveLLMConfig();
    } catch {
      return;
    }
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);
  });

  afterEach(async () => {
    if (!llmConfig) return;
    await cleanupTestDir(testDir);
  });

  it("creates a new node when user asks to add 分数 under 数学", async () => {
    if (!llmConfig) return;
    const input: AgentFlowInput = {
      userId: "user1",
      userMessage: "我需要在数学节点下添加一个分数节点",
      selectedNodeId: "math",
      dataDir: testDir,
      llmConfig,
    };

    const events: SSEEvent[] = [];
    const generator = executeAgentFlow(input);
    for await (const event of generator) {
      events.push(event);
      console.log(`[E2E] event: ${event.type}`);
    }

    const doneEvent = findEvent(events, "done");
    assert.ok(doneEvent, "Should have done event");

    const errorEvents = events.filter(e => e.type === "error");
    assert.ok(errorEvents.length === 0, `Should not have error events, got: ${errorEvents.map(e => (e as any).content)}`);

    const toolResults = getToolCallResults(events);
    assert.ok(toolResults.length >= 1, `Expected at least 1 tool call, got ${toolResults.length}`);

    const mathNode = await ctx.mapService.readNode("user1", "math");
    assert.ok(mathNode.children.length > 0, "math should have at least one child after agent action");

    const newNodeId = mathNode.children[mathNode.children.length - 1];
    const newNode = await ctx.mapService.readNode("user1", newNodeId);
    assert.ok(newNode.status, `New node ${newNodeId} should have a status`);
  });
});
