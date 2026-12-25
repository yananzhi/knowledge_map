import assert from "node:assert/strict";
import { it } from "node:test";
import os from "node:os";
import path from "node:path";
import fse from "fs-extra";
import { ChatService } from "../services/chat-service.js";
import { ConfigService } from "../services/config-service.js";
import { sessionTurnRegistry } from "../services/concurrency/session-turn-registry.js";
import type { AutoCompactionEvent } from "../services/chat-auto-compaction.js";
import type { LLMConfig } from "../services/llm/llm.js";
import {
  AUTO_COMPACT_USER, readHistoryFixture, seedAutoCompactHistory, seedAutoCompactSettings,
} from "../test-cases/session-auto-compact-real/fixture.js";

/** Actual provider requests; auxiliary summaries are deliberately not represented as replay recordings. */
it("real: automatic Compact persists, retains original history, recalls facts after reopen, and stops when disabled", { timeout: 600_000 }, async (t) => {
  if (process.env.KW_AUTO_COMPACT_REAL !== "1") {
    t.skip("Set KW_AUTO_COMPACT_REAL=1 to allow actual provider requests in an isolated data directory");
    return;
  }
  const dataDir = await fse.mkdtemp(path.join(os.tmpdir(), "kw-auto-compact-real-"));
  const fixture = await readHistoryFixture();
  const config = await seedAutoCompactSettings(dataDir);
  const original = await seedAutoCompactHistory(dataDir);
  const settings = new ConfigService(dataDir);
  assert.equal((await settings.readConnections(AUTO_COMPACT_USER)).auto_compaction_enabled, false);
  await settings.updateAutoCompactionEnabled(AUTO_COMPACT_USER, true);
  const events: AutoCompactionEvent[] = [];
  const run = async (service: ChatService, question: string, currentConfig: LLMConfig): Promise<string> => {
    const lease = sessionTurnRegistry.tryClaim(AUTO_COMPACT_USER, original.id);
    assert.ok(lease);
    try {
      const stored = await service.appendMessage(AUTO_COMPACT_USER, original.id, { role: "user", content: question, ts: new Date().toISOString() });
      const protectedMessageId = stored?.messages.at(-1)?.id;
      assert.ok(protectedMessageId);
      const enabled = (await settings.readConnections(AUTO_COMPACT_USER)).auto_compaction_enabled;
      const turn = await service.chatStream(AUTO_COMPACT_USER, question, currentConfig,
        "只依据会话事实回答，精确保留唯一事实码、节点ID、未完成要求和最近暗号。", undefined, undefined,
        undefined, undefined, undefined, AbortSignal.timeout(180_000), 180_000, undefined, undefined, original.id,
        { enabled, lease, protectedMessageId, onEvent: async event => { events.push(event); } });
      const answer = await turn.result.text;
      await service.appendMessage(AUTO_COMPACT_USER, original.id, { role: "assistant", content: answer, ts: new Date().toISOString(), status: "complete" });
      return answer;
    } finally { lease.release(); }
  };
  try {
    await run(new ChatService(dataDir), fixture.question, config);
    const reopened = new ChatService(dataDir);
    const compacted = await reopened.readSession(AUTO_COMPACT_USER, original.id);
    assert.ok(compacted?.compaction, "normal new-turn path must publish a checkpoint");
    assert.deepEqual(compacted.messages.slice(0, original.messages.length), original.messages, "raw history is immutable");
    assert.equal(events.filter(event => event.outcome === "completed").length, 1);
    assert.ok(compacted.compaction.summary.includes("ORCHID-5831"));
    const answer = await run(reopened, fixture.question, config);
    for (const fact of ["ORCHID-5831", "math-orchid", "紫色清单", "RECENT-MINT-274"]) assert.ok(answer.includes(fact), `reopened response must preserve ${fact}`);
    const beforeDisabled = (await reopened.readSession(AUTO_COMPACT_USER, original.id))?.compaction;
    await settings.updateAutoCompactionEnabled(AUTO_COMPACT_USER, false);
    await reopened.appendMessage(AUTO_COMPACT_USER, original.id, { role: "user", content: fixture.background.repeat(700), ts: new Date().toISOString() });
    await reopened.appendMessage(AUTO_COMPACT_USER, original.id, { role: "assistant", content: "以上背景已结束。", ts: new Date().toISOString(), status: "complete" });
    const disabledAnswer = await run(reopened, "请只回复 DISABLED-OK，不调用工具。", config);
    assert.ok(disabledAnswer.includes("DISABLED-OK"), "disabled setting must still allow a successful normal answer");
    assert.deepEqual((await reopened.readSession(AUTO_COMPACT_USER, original.id))?.compaction, beforeDisabled);
    assert.equal(events.filter(event => event.outcome === "completed").length, 1);
    t.diagnostic(`real provider acceptance passed; isolated root: ${dataDir}`);
  } finally {
    // Keep isolated real-test evidence for diagnosis; never touch the user's application root.
    t.diagnostic(`isolated evidence retained: ${dataDir}`);
  }
});
