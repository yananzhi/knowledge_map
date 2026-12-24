import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import dotenv from "dotenv";
import { generateText } from "ai";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { createModel, type LLMConfig } from "../services/llm/llm.js";
import {
  buildCompactionPrompt,
  createCompactionCheckpoint,
  prepareCompaction,
} from "../services/chat-compaction.js";
import { ChatService } from "../services/chat-service.js";
import { getDirname } from "../test-cases/_runner/path-helpers.js";

interface CompactFixture {
  readonly messages: readonly { readonly role: "user" | "assistant"; readonly content: string }[];
  readonly expected_early_fact: string;
  readonly expected_recent_fact: string;
  readonly expected_pending_fact: string;
}

const testDir = path.resolve(getDirname(import.meta.url), "../test-cases/session-compact-p0");
const projectRoot = path.resolve(getDirname(import.meta.url), "../../..");
const fixture = fse.readJsonSync(path.join(testDir, "history.json")) as CompactFixture;
const dataDir = path.join(os.tmpdir(), `knowledge-map-compact-real-${process.pid}`);

function resolveLlmConfig(): LLMConfig | null {
  dotenv.config({ path: path.join(projectRoot, ".env") });
  const apiKey = process.env.LLM_API_KEY?.trim();
  const baseUrl = process.env.LLM_BASE_URL?.trim();
  const model = process.env.LLM_MODEL?.trim();
  if (!apiKey || !baseUrl || !model) return null;
  const protocol = process.env.LLM_PROTOCOL?.trim() || "openai";
  if (protocol !== "openai" && protocol !== "openai-responses" && protocol !== "anthropic" && protocol !== "google") {
    throw new Error(`Unsupported Compact test protocol: ${protocol}`);
  }
  return {
    protocol,
    provider: process.env.LLM_PROVIDER?.trim() || "compact-test",
    model,
    api_key: apiKey,
    base_url: baseUrl,
    max_tokens: 1_024,
  };
}

describe("session Compact real-model acceptance", () => {
  before(async () => {
    await fse.remove(dataDir);
  });

  after(async () => {
    await fse.remove(dataDir);
  });

  it("persists the summary and answers from compacted and recent facts after reopening", async (t) => {
    const llmConfig = resolveLlmConfig();
    if (!llmConfig) {
      t.skip("Configure LLM_API_KEY, LLM_BASE_URL, and LLM_MODEL in .env to run the real Compact acceptance case");
      return;
    }

    const userId = "compact-real-acceptance";
    const initialService = new ChatService(dataDir);
    const session = await initialService.createSession(userId, { title: "Compact real acceptance" });
    for (const message of fixture.messages) {
      await initialService.appendMessage(userId, session.id, {
        role: message.role,
        content: message.content,
        ts: new Date().toISOString(),
        status: "complete",
      });
    }

    const before = await initialService.readSession(userId, session.id);
    assert.ok(before);
    const plan = prepareCompaction(before.messages, before.compaction);
    assert.ok(plan, "fixture must contain a compactable prefix");
    assert.ok(plan.sourceMessages.some(({ content }) => content.includes(fixture.expected_early_fact)));
    assert.ok(plan.retainedMessages.some(({ content }) => content.includes(fixture.expected_recent_fact)));

    const summaryResult = await generateText({
      model: createModel({
        ...llmConfig,
        thinking_mode: "disabled",
        thinking_effort: "off",
        max_tokens: 1_024,
      }),
      system: "你是知识地图 Agent 的会话摘要器。保留可验证事实、用户约束、已完成事项和待办；不得编造。摘要尽量不超过原文长度的四分之一，用中文输出简洁摘要。",
      prompt: buildCompactionPrompt(plan),
      maxOutputTokens: 1_024,
      abortSignal: AbortSignal.timeout(120_000),
    });
    assert.notEqual(summaryResult.finishReason, "length", "summary must not be truncated");
    const checkpoint = createCompactionCheckpoint(plan, summaryResult.text, llmConfig.model);
    assert.ok(checkpoint.summary.includes(fixture.expected_early_fact), "summary must preserve the unique early fact");
    assert.ok(checkpoint.summary.includes("待办"), "summary should retain pending work");
    assert.equal(await initialService.storeCompactionCheckpoint(userId, session.id, checkpoint, before.compaction), true);

    const reopenedService = new ChatService(dataDir);
    const reopened = await reopenedService.readSession(userId, session.id);
    assert.ok(reopened?.compaction, "checkpoint should survive a fresh ChatService read");
    assert.equal(reopened.messages.length, fixture.messages.length, "original messages must remain stored");

    const turn = await reopenedService.chatStream(
      userId,
      "请用两行回答：第一行给出早期唯一事实码；第二行说出最近保留的手动压缩策略。不要遗漏原文中的事实。",
      llmConfig,
      "只依据会话内容回答。若内容存在，精确复述关键短语。",
      undefined,
      createModel(llmConfig),
      undefined,
      undefined,
      undefined,
      AbortSignal.timeout(120_000),
      120_000,
      undefined,
      undefined,
      session.id,
    );
    const answer = await turn.result.text;
    assert.ok(answer.includes(fixture.expected_early_fact), `answer must include the compacted fact; got: ${answer}`);
    assert.ok(answer.includes("最近两轮"), `answer must include the recent raw-turn fact; got: ${answer}`);
    assert.ok(turn.messages.some((message) => message.content.includes(fixture.expected_recent_fact)));
    assert.ok(turn.messages.some((message) => message.content.includes(checkpoint.summary)));
    assert.ok(!turn.messages.some((message) => message.content.includes("请在本次验收中记住唯一事实码")));
  });
});
