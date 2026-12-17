/**
 * skill-file-source-warn-noise.test.ts — O3 回归：用户 Skill 根缺席不得每 turn 刷 warn。
 *
 * 走**真实接线**（executeAgentFlow 的 run1 registry 新建点），不是单测过滤器：
 * M4 §0 写明「用户 skills 子目录缺席是常态」，此前每 turn 直通 onWarn ⇒ DEV 每 turn 多一条
 * `{"msg":"agent-flow: skill file-source","message":"skill file-source: root missing or unreadable: …/u1/skills"}`。
 * 口径：连跑 3 个 turn，该 warn **恰好 1 条**（首次，带完整路径）；项目根缺席不在过滤范围。
 * 注意 registry 行为零变化由既有金丝雀覆盖（file-source*.test.ts / guided-learning-hash.test.ts）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { executeAgentFlow, type AgentFlowInput } from "./agent-flow.js";
import { createMockModel } from "./mock-llm.js";
import { TestContext } from "./test-context.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-skill-warn-noise-${process.pid}-${Date.now()}`);
const USER_ID = "u1";
/** 过滤器的键就是这个路径；本文件用唯一 TEST_DIR ⇒ 进程内不会有别的用例先占用该根。 */
const USER_SKILLS_DIR = path.join(TEST_DIR, USER_ID, "skills");

function llmConfig() {
  return {
    protocol: "openai",
    provider: "mock",
    model: "mock-model",
    api_key: "test-key",
    base_url: "http://localhost",
  };
}

/** 捕获 console.warn（logWarn 的出口），返回按 msg 取 message 的取用函数。 */
function captureWarns(): { messagesOf: (msg: string) => string[]; restore: () => void } {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
  };
  return {
    messagesOf: (msg: string) =>
      lines.flatMap((line) => {
        try {
          const parsed = JSON.parse(line) as { msg?: unknown; message?: unknown };
          if (parsed.msg !== msg) return [];
          return [typeof parsed.message === "string" ? parsed.message : ""];
        } catch {
          return [];
        }
      }),
    restore: () => {
      console.warn = original;
    },
  };
}

async function runTurn(userMessage: string): Promise<SSEEvent[]> {
  const events: SSEEvent[] = [];
  const model = createMockModel({ text: "好的" });
  const generator = executeAgentFlow({
    userId: USER_ID,
    userMessage,
    dataDir: TEST_DIR,
    llmConfig: llmConfig(),
    modelOverride: model as never,
    skillBatch: true,
  } satisfies AgentFlowInput);
  for await (const event of generator) events.push(event);
  return events;
}

describe("O3: 用户 Skill 根缺席的 warn 噪音", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("连跑 3 个 turn：root missing warn 恰好 1 条（首次带完整路径）", async () => {
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser(USER_ID, [{ id: "math", label: "数学" }]);
    await ctx.chatService.createSession(USER_ID);
    assert.equal(fse.pathExistsSync(USER_SKILLS_DIR), false, "前置：用户 skills 根确实缺席（M4 §0 的常态）");

    const captured = captureWarns();
    try {
      for (let turn = 1; turn <= 3; turn++) {
        const events = await runTurn(`第 ${turn} 轮`);
        assert.equal(events.filter((e) => e.type === "error").length, 0, `第 ${turn} 轮不应报错`);
        assert.equal(events.filter((e) => e.type === "done").length, 1, `第 ${turn} 轮应有 1 个 done`);
      }
    } finally {
      captured.restore();
    }

    const missingRoots = captured
      .messagesOf("agent-flow: skill file-source")
      .filter((message) => message.includes("root missing or unreadable"));

    assert.equal(
      missingRoots.length,
      1,
      `3 个 turn 只应报首次（每进程每根一次），实际 ${missingRoots.length} 条：${JSON.stringify(missingRoots)}`,
    );
    assert.ok(
      missingRoots[0].includes(USER_SKILLS_DIR),
      `首次 warn 应带完整路径，实际：${missingRoots[0]}`,
    );
  });
});
