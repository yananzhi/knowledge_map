/**
 * 86-user-skill-execution-real.test.ts — 文件源（用户自定义）Skill 的真实 LLM 端到端验收。
 *
 * 为什么必须真机（CLAUDE.md「Agent 改动的端到端验证」）：mock 只能证明"接线不再吞掉委托"；
 * 真机要证明两件 mock 证不了的事：
 *   ① 真 LLM 看见 run1 manifest 里的用户 Skill 一行，会**真的调用 activate_skill**；
 *   ② 激活后执行轮的 system 里真的带上了 SKILL.md 的 instructions 正文 —— 直接读 LLM 原始日志
 *      断言（等价于回答"用户自定义 Skill 到底有没有发给 LLM"）。
 *
 * 走**生产接线**：skillBatch 常开 + 文件源路径 `<dataDir>/<userId>/skills/<name>/SKILL.md`；
 * 不 mock LLM、不 mock 装配，只把 ask_user 交给自动应答器（否则挂起等真人，等于挂死）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { executeAgentFlow } from "../agents/agent-flow.js";
import { TestContext } from "../agents/test-context.js";
import { ConfigService } from "../services/config-service.js";
import { ChatService } from "../services/chat-service.js";
import { resolveRealLLMConfig } from "./_helpers.js";
import { startAskAutoAnswer } from "../test-cases/_runner/ask-answer-harness.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-user-skill-real-${process.pid}`);
const USER = "u1";
const SKILL_NAME = "exam-review";
/** 只在 SKILL.md 正文里出现的指纹 ⇒ 命中即"instructions 正文发给了 LLM"。 */
const BODY_MARKER = "DIAGNOSE-THEN-GUIDE-9F3A";
const SKILL_DESCRIPTION =
  "考试交卷后复盘错题：先用提问弄清学生是没读懂题、概念不清楚，还是有思路但做错了，再一步步带他做对。用户刚提交考试答案、或说某道错题不会做时用。";

const SKILL_MD = `---
name: ${SKILL_NAME}
description: "${SKILL_DESCRIPTION}"
version: 1
---
## 复盘错题（考试交卷后）
流程代号 ${BODY_MARKER}：
1) 先诊断，别急着讲答案：用 ask_user 问清这道错题是「没读懂题目」「概念不清楚」「有思路但做错了」还是「完全是瞎蒙的」，timeout_mode 用 short。
2) 再引导：按学生的回答，一步一步带他重做这道题，每步都停下来确认他跟上了，不要一口气把答案讲完。
`;

/** 收集一个 turn 的全部 SSE 事件与助手文本。 */
async function runTurn(userMessage: string): Promise<{ events: SSEEvent[]; text: string }> {
  const events: SSEEvent[] = [];
  let text = "";
  for await (const e of executeAgentFlow({
    userId: USER,
    userMessage,
    dataDir: TEST_DIR,
    llmConfig: {},
    skillBatch: true,
  })) {
    events.push(e);
    if (e.type === "text" && typeof e.content === "string") text += e.content;
  }
  return { events, text };
}

/** 读该用户全部 LLM 原始日志（一次 turn 的请求/响应都在里面）。 */
async function readRawLogs(): Promise<string> {
  const dir = path.join(TEST_DIR, USER, "llm-raw-logs");
  if (!(await fse.pathExists(dir))) return "";
  const files = (await fse.readdir(dir)).filter((f) => f.endsWith(".log"));
  const parts: string[] = [];
  for (const f of files) parts.push(await fse.readFile(path.join(dir, f), "utf8"));
  return parts.join("\n");
}

describe("86-user-skill-execution (real)", () => {
  it("real: 用户自定义 Skill 被激活后，instructions 正文真的进了执行轮的 LLM 请求", { timeout: 900_000 }, async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) {
      console.warn("跳过：real_llm 配置为 env_default，需 test-config.json 的 real_llm 对象");
      return;
    }
    const ctx = new TestContext(TEST_DIR);
    // ask_user 自动应答（按首选项），避免执行轮挂起等真人。
    const auto = startAskAutoAnswer(TEST_DIR, USER, (ask) => ({
      selected_options: ask.options.length > 0 ? [ask.options[0]] : [],
      free_text: "",
    }));
    try {
      await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
      const index = await ctx.chatService.readIndex(USER);
      if (!index.active_session_id) await ctx.chatService.createSession(USER);
      // 生产文件源路径：用户自定义 Skill 落盘
      await fse.outputFile(
        path.join(TEST_DIR, USER, "skills", SKILL_NAME, "SKILL.md"),
        SKILL_MD,
        "utf8",
      );
      // 磁盘 LLM 切真配置（flow 从 config.json 读 key）
      const configService = new ConfigService(TEST_DIR);
      await configService.addLLMConfig(USER, "real-llm", {
        protocol: realCfg.protocol,
        provider: realCfg.provider ?? "test",
        model: realCfg.model,
        api_key: realCfg.api_key,
        base_url: realCfg.base_url,
        proxy_url: realCfg.proxy_url,
        openai_store: realCfg.openai_store,
        max_tokens: 16384,
      });
      await configService.setActiveLLM(USER, "real-llm");

      const { events, text } = await runTurn("我刚交了小测验，有一道题我不会做，你帮我看看我到底哪儿没学明白？");
      const toolStarts = events
        .filter((e) => e.type === "tool_call_start")
        .map((e) => String((e as { tool_name?: unknown }).tool_name));
      console.log("tool sequence:", toolStarts.join(" → "));
      console.log("assistant text tail:", text.slice(-400));

      // ① 真 LLM 看见 run1 manifest 里的用户 Skill 一行后，自主激活它
      assert.ok(
        toolStarts.includes("activate_skill"),
        `真实 LLM 应激活用户 Skill（description 已写明触发条件），实际工具序列: ${toolStarts.join(",")}`,
      );

      // ② 执行轮：instructions 正文真的进了发给 LLM 的请求（读原始日志，非推测）
      const rawLog = await readRawLogs();
      assert.ok(
        rawLog.includes(`### ${SKILL_NAME}`),
        "执行轮的 system 应含「## 已激活 Skill / ### exam-review」段（装配链未把用户 Skill 吞掉）",
      );
      assert.ok(
        rawLog.includes(BODY_MARKER),
        "SKILL.md 的 instructions 正文必须出现在发给 LLM 的请求里（此前只有 manifest 一行进得去）",
      );

      // ③ 单 turn 形状：user 消息一条，助手消息 run1+执行轮 ≥2，单 done
      const history = await new ChatService(TEST_DIR).readHistory(USER);
      assert.equal(history.filter((m) => m.role === "user").length, 1, "同一 turn 不得重复落 user 消息");
      assert.ok(
        history.filter((m) => m.role === "assistant").length >= 2,
        "run1（收尾）+ 执行轮各应有一条助手消息",
      );
      assert.equal(events.filter((e) => e.type === "done").length, 1, "全局单 done");
    } finally {
      auto.stop();
      await removeDirWithRetry(TEST_DIR);
    }
  });
});
