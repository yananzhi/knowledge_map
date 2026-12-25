import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import os from "node:os";
import path from "node:path";
import fse from "fs-extra";
import { ChatMessageSchema, type ChatSession } from "@knowledge-world/shared";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { createMockModel } from "../agents/mock-llm.js";
import { ChatService } from "./chat-service.js";
import { ChatContextBudgetError, type AutoCompactionEvent } from "./chat-auto-compaction.js";
import { createCompactionCheckpoint, prepareCompaction } from "./chat-compaction.js";
import { sessionTurnRegistry } from "./concurrency/session-turn-registry.js";
import { withGitWorkspaceGate } from "./concurrency/git-workspace-gate.js";
import type { LLMConfig } from "./llm/llm.js";

const CONFIG: LLMConfig = {
  protocol: "openai", provider: "mock", model: "mock", api_key: "test", base_url: "http://localhost",
  max_tokens: 2_048, context_window_tokens: 150_000,
};

describe("automatic compaction admission and publication", () => {
  let root: string;
  let service: ChatService;
  let session: ChatSession;
  let events: AutoCompactionEvent[];

  beforeEach(async () => {
    root = await fse.mkdtemp(path.join(os.tmpdir(), "kw-auto-compact-"));
    service = new ChatService(root);
    events = [];
    session = await service.createSession("user", { title: "automatic acceptance" });
    session.messages = Array.from({ length: 5 }, (_, turn) => [
      ChatMessageSchema.parse({ id: `u${turn}`, role: "user", content: `fact-${turn} ${"history ".repeat(1_500)}`, ts: new Date().toISOString() }),
      ChatMessageSchema.parse({ id: `a${turn}`, role: "assistant", content: `answer-${turn} ${"details ".repeat(1_500)}`, ts: new Date().toISOString() }),
    ]).flat();
    await fse.writeJson(sessionPath(), session);
  });

  afterEach(async () => {
    await fse.remove(root);
  });

  function sessionPath(): string {
    return path.join(root, "user", "chat-sessions", `${session.id}.json`);
  }

  async function run(model: LanguageModelV3, options: {
    enabled?: boolean; config?: LLMConfig; signal?: AbortSignal; staleLease?: boolean; withContext?: boolean;
  } = {}) {
    const lease = sessionTurnRegistry.tryClaim("user", session.id);
    assert.ok(lease);
    const stored = await service.appendMessage("user", session.id, {
      id: "current", role: "user", content: "CURRENT-REQUEST", ts: new Date().toISOString(),
      ...(options.withContext ? {
        selection_contexts: [{
          text: "QUOTE-FINGERPRINT", instruction: "EXPLAIN-INSTRUCTION", truncated: false,
          source: { type: "page" as const, nodeId: "test-node", pageTitle: "Test page", htmlFile: "intro.html" },
          location: { headingPath: [], blockTag: "p", blockIndex: 0, startOffset: 0, endOffset: 17 },
        }],
        current_context: { page: { nodeId: "test-node", htmlFile: "intro.html", title: "CURRENT-PAGE-FINGERPRINT" } },
      } : {}),
    });
    assert.ok(stored);
    if (options.staleLease) lease.release();
    try {
      const turn = await service.chatStream(
        "user", "CURRENT-REQUEST", options.config ?? CONFIG, "system", undefined, model,
        undefined, undefined, undefined, options.signal, undefined, undefined, undefined, session.id,
        { enabled: options.enabled ?? true, protectedMessageId: "current", lease, onEvent: async (event) => { events.push(event); } },
      );
      const answer = await turn.result.text;
      return { ...turn, answer };
    } finally {
      lease.release();
    }
  }

  it("keeps two completed turns and current input, sends it once, and persists only the checkpoint", async () => {
    const model = createMockModel({ multiRound: [{ text: "Facts and pending constraints retained." }, { text: "continued" }] });
    const turn = await run(model);
    assert.equal(turn.answer, "continued");
    assert.ok(!turn.messages.some((message) => String(message.content).includes("fact-0")));
    for (const token of ["fact-3", "answer-3", "fact-4", "answer-4"]) {
      assert.ok(turn.messages.some((message) => String(message.content).includes(token)));
    }
    assert.equal(turn.messages.filter((message) => message.content === "CURRENT-REQUEST").length, 1);
    const saved = await service.readSession("user", session.id);
    assert.deepEqual(saved?.messages.slice(0, 10), session.messages);
    assert.equal(saved?.compaction?.covered_through_message_id, "a2");
    assert.equal(events.at(-1)?.outcome, "completed");
    assert.ok((events.at(-1)?.after?.estimatedInputTokens ?? Infinity) < events[0]!.before.estimatedInputTokens);
  });

  for (const enabled of [false, true]) {
    it(`preserves current selection and page metadata once with enabled=${enabled}`, async () => {
      const model = createMockModel({ multiRound: enabled
        ? [{ text: "Facts preserved." }, { text: "continued" }]
        : [{ text: "continued" }] });
      const turn = await run(model, { enabled, withContext: true });
      const prompt = JSON.stringify(turn.messages);
      for (const token of ["QUOTE-FINGERPRINT", "EXPLAIN-INSTRUCTION", "CURRENT-PAGE-FINGERPRINT", "CURRENT-REQUEST"]) {
        assert.equal(prompt.split(token).length - 1, 1, `${token} must be present once`);
      }
    });
  }

  for (const scenario of ["disabled", "short", "unknown-window", "image", "stale-lease"] as const) {
    it(`makes no summary request for ${scenario}`, async () => {
      if (scenario === "short") session.messages = session.messages.slice(-4);
      if (scenario === "image") session.messages[0]!.images = [{ id: "att_missing", mediaType: "image/png", bytes: 1 }];
      await fse.writeJson(sessionPath(), session);
      let calls = 0;
      const model = createMockModel({ text: "main only", onCallOptions: () => { calls++; } });
      const turn = await run(model, {
        enabled: scenario !== "disabled", staleLease: scenario === "stale-lease",
        config: scenario === "unknown-window" ? { ...CONFIG, context_window_tokens: undefined } : CONFIG,
      });
      assert.equal(turn.answer, "main only");
      assert.equal(calls, 1);
      assert.equal((await service.readSession("user", session.id))?.compaction, undefined);
    });
  }

  it("assesses all history before the old 80-message truncation", async () => {
    session.messages = Array.from({ length: 42 }, (_, index) => [
      ChatMessageSchema.parse({ id: `u${index}`, role: "user", content: `EARLY-${index} ${"padding ".repeat(index < 12 ? 450 : 2)}`, ts: new Date().toISOString() }),
      ChatMessageSchema.parse({ id: `a${index}`, role: "assistant", content: `answer-${index}`, ts: new Date().toISOString() }),
    ]).flat();
    await fse.writeJson(sessionPath(), session);
    const observed: string[] = [];
    const model = createMockModel({
      multiRound: [{ text: "Early facts preserved." }, { text: "continued" }],
      onCallOptions: (options) => { observed.push(JSON.stringify(options.prompt)); },
    });
    const turn = await run(model, { config: { ...CONFIG, context_window_tokens: 55_000 } });
    assert.equal(turn.answer, "continued");
    assert.ok(observed[0]?.includes("EARLY-0"), "summary must see earliest raw facts before legacy truncation");
    assert.equal((await service.readSession("user", session.id))?.compaction?.covered_through_message_id, "a39");
  });

  for (const scenario of ["unknown-window", "summary-failure"] as const) {
    it(`retains the old truncation fallback for long history after ${scenario}`, async () => {
      session.messages = Array.from({ length: 42 }, (_, index) => [
        ChatMessageSchema.parse({ id: `u${index}`, role: "user", content: `OLD-${index} ${"padding ".repeat(index < 12 ? 450 : 2)}`, ts: new Date().toISOString() }),
        ChatMessageSchema.parse({ id: `a${index}`, role: "assistant", content: `answer-${index}`, ts: new Date().toISOString() }),
      ]).flat();
      await fse.writeJson(sessionPath(), session);
      const model = createMockModel({ multiRound: scenario === "summary-failure"
        ? [{ error: { type: "provider_error", message: "unavailable" } }, { text: "fallback" }]
        : [{ text: "fallback" }] });
      const turn = await run(model, { config: { ...CONFIG, context_window_tokens: scenario === "unknown-window" ? undefined : 55_000 } });
      assert.equal(turn.answer, "fallback");
      assert.ok(!turn.messages.some((message) => String(message.content).includes("OLD-0 ")));
      assert.ok(turn.messages.some((message) => String(message.content).includes("被截断")));
      assert.equal((await service.readSession("user", session.id))?.compaction, undefined);
    });
  }

  it("blocks a main request after failed summary under hard pressure", async () => {
    let calls = 0;
    const model = createMockModel({
      multiRound: [{ error: { type: "provider_error", message: "summary failed" } }, { text: "must not run" }],
      onCallOptions: () => { calls++; },
    });
    await assert.rejects(run(model, { config: { ...CONFIG, context_window_tokens: 120_000 } }), ChatContextBudgetError);
    assert.equal(calls, 1);
    assert.equal((await service.readSession("user", session.id))?.compaction, undefined);
  });

  it("falls back below hard pressure if the single summary attempt fails", async () => {
    let calls = 0;
    const model = createMockModel({
      multiRound: [{ error: { type: "provider_error", message: "SENSITIVE-PROVIDER-BODY" } }, { text: "fallback" }],
      onCallOptions: () => { calls++; },
    });
    const turn = await run(model);
    assert.equal(turn.answer, "fallback");
    assert.equal(calls, 2);
    assert.ok(turn.messages.some((message) => String(message.content).includes("fact-0")));
    assert.equal((await service.readSession("user", session.id))?.compaction, undefined);
    assert.equal(events.at(-1)?.outcome, "failed");
    assert.ok(!JSON.stringify(events).includes("SENSITIVE-PROVIDER-BODY"));
  });

  it("does not dispatch main when retained context alone exceeds the hard budget", async () => {
    let calls = 0;
    const model = createMockModel({ text: "summary", onCallOptions: () => { calls++; } });
    await assert.rejects(run(model, { config: { ...CONFIG, context_window_tokens: 30_000 } }), ChatContextBudgetError);
    assert.equal(calls, 0, "even the summary cannot fit this budget");
    assert.equal((await service.readSession("user", session.id))?.compaction, undefined);
  });

  it("cancels during summary without publishing or dispatching main", async () => {
    const controller = new AbortController();
    let calls = 0;
    const model = createMockModel({ text: "summary", onCallOptions: () => { calls++; controller.abort(); } });
    await assert.rejects(run(model, { signal: controller.signal }), { name: "AbortError" });
    assert.equal(calls, 1);
    assert.equal((await service.readSession("user", session.id))?.compaction, undefined);
    assert.equal(events.at(-1)?.outcome, "cancelled");
  });

  it("keeps concurrent appended tail messages when publishing", async () => {
    const plan = prepareCompaction(session.messages);
    assert.ok(plan);
    const checkpoint = createCompactionCheckpoint(plan, "Preserve the established goal.", "mock");
    await service.appendMessage("user", session.id, { id: "tail", role: "user", content: "new suffix", ts: new Date().toISOString() });
    assert.equal(await service.storeCompactionCheckpoint("user", session.id, checkpoint, undefined), true);
    const saved = await service.readSession("user", session.id);
    assert.equal(saved?.messages.at(-1)?.id, "tail");
    assert.equal(saved?.messages.length, 11);
  });

  it("rejects an older concurrent checkpoint and rebuilds safely after covered edits", async () => {
    const plan = prepareCompaction(session.messages);
    assert.ok(plan);
    const first = createCompactionCheckpoint(plan, "First compact summary.", "mock");
    const stale = createCompactionCheckpoint(plan, "Stale compact summary.", "mock");
    assert.equal(await service.storeCompactionCheckpoint("user", session.id, first, undefined), true);
    assert.equal(await service.storeCompactionCheckpoint("user", session.id, stale, undefined), false);
    await service.appendOrUpdateMessage("user", session.id, { ...session.messages[0]!, content: `Edited goal ${"context ".repeat(500)}` });
    const edited = await service.readSession("user", session.id);
    assert.ok(edited);
    const freshPlan = prepareCompaction(edited.messages, edited.compaction);
    assert.ok(freshPlan);
    assert.equal(freshPlan.previousSummary, undefined);
    const rebuilt = createCompactionCheckpoint(freshPlan, "Edited goal preserved.", "mock");
    assert.equal(await service.storeCompactionCheckpoint("user", session.id, rebuilt, edited.compaction), true);
  });

  it("rejects publication if the covered prefix changes while waiting for the Git gate", async () => {
    const plan = prepareCompaction(session.messages);
    assert.ok(plan);
    const checkpoint = createCompactionCheckpoint(plan, "Preserve the established goal.", "mock");
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const gate = withGitWorkspaceGate(path.join(root, "user"), async () => { enter(); await held; });
    await entered;
    const publishing = service.storeCompactionCheckpoint("user", session.id, checkpoint, undefined);
    session.messages[0]!.content = "changed by rollback";
    await fse.writeJson(sessionPath(), session);
    release();
    await gate;
    assert.equal(await publishing, false);
    assert.equal((await service.readSession("user", session.id))?.compaction, undefined);
  });

  it("honors cancellation before the transaction decision without changing the old checkpoint", async () => {
    const controller = new AbortController();
    const plan = prepareCompaction(session.messages);
    assert.ok(plan);
    const checkpoint = createCompactionCheckpoint(plan, "Preserve the established goal.", "mock");
    const guarded = new ChatService(root, { transactionHooks: { afterPrepare: () => { controller.abort(); } } });
    await assert.rejects(guarded.storeCompactionCheckpoint("user", session.id, checkpoint, undefined, controller.signal), /transaction aborted/);
    assert.equal((await service.readSession("user", session.id))?.compaction, undefined);
    assert.deepEqual((await service.readSession("user", session.id))?.messages, session.messages);
  });

  it("reads original session when an optional checkpoint is corrupt", async () => {
    await fse.writeJson(sessionPath(), { ...session, compaction: { version: 99, summary: null } });
    const loaded = await service.readSession("user", session.id);
    assert.ok(loaded, "optional checkpoint corruption must not hide raw history");
    assert.deepEqual(loaded.messages, session.messages);
    assert.equal(loaded.compaction, undefined);
  });

  it("sends legacy history with missing image metadata", async () => {
    await fse.ensureDir(path.join(root, "legacy"));
    await fse.writeJson(path.join(root, "legacy", "chat-history.json"), [
      { role: "user", content: "LEGACY-FACT", ts: "2026-01-01T00:00:00.000Z" },
    ]);
    const turn = await service.chatStream("legacy", "continue", CONFIG, "system", undefined, createMockModel({ text: "legacy reply" }));
    assert.equal(await turn.result.text, "legacy reply");
    assert.ok(turn.messages.some((message) => message.content === "LEGACY-FACT"));
  });
});
