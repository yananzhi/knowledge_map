/**
 * skill-author-build-system-real.test.ts — R-4：skill-author 建系统 Skill 全流程真机。
 *
 * 设计：docs/全面skill化/7. Skill系统重构/4-验收E2E设计.md §4（R-4）。
 * 访谈含 kind 一问 → 起草 → 审核 → 确认 → 落盘 → 下一轮常驻块可见。
 *
 * 86 系写法（直调 executeAgentFlow，无录制）：turn 传真 llmConfig（生产同形——
 * 聊天路由就是这么传的；传 {} 则工具侧审核无 key 跳过，R-4 的"审核"一步验不到）。
 * ask 自动应答确定性选择：kind 问选"系统"、review 转述问选"坚持"、其余首选项。
 *
 * 审核"跑过"的证据：trace 里 `author_skill_review` 事件（跑过即记，S17 落盘事件）。
 * 拦下分支（gated=true）由 E2E-5B 活体覆盖 + 工具 mock 覆盖；R-4 用干净草稿不断言拦下。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { executeAgentFlow } from "../agents/agent-flow.js";
import { TestContext } from "../agents/test-context.js";
import { ConfigService } from "../services/config-service.js";
import { resolveRealLLMConfig } from "./_helpers.js";
import { startAskAutoAnswer } from "../test-cases/_runner/ask-answer-harness.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-author-system-real-${process.pid}`);
const USER = "u1";

interface RealCfg {
  protocol: "openai" | "openai-responses" | "anthropic" | "google";
  provider?: string;
  model: string;
  api_key: string;
  base_url: string;
  proxy_url?: string;
  openai_store?: boolean;
}

async function runTurn(userMessage: string, cfg: RealCfg): Promise<{ events: SSEEvent[]; text: string }> {
  const events: SSEEvent[] = [];
  let text = "";
  for await (const e of executeAgentFlow({
    userId: USER,
    userMessage,
    dataDir: TEST_DIR,
    llmConfig: {
      protocol: cfg.protocol,
      provider: cfg.provider ?? "test",
      model: cfg.model,
      api_key: cfg.api_key,
      base_url: cfg.base_url,
      ...(cfg.proxy_url ? { proxy_url: cfg.proxy_url } : {}),
      ...(cfg.openai_store !== undefined ? { openai_store: cfg.openai_store } : {}),
      max_tokens: 16384,
    },
    skillBatch: true,
  })) {
    events.push(e);
    if (e.type === "text" && typeof e.content === "string") text += e.content;
  }
  return { events, text };
}

/** raw-log 快照（名 → mtime）：同会话同名文件会被 turn2 覆盖，隔离必须看 mtime 不能只看名字。 */
async function snapshotRawLogs(): Promise<Map<string, number>> {
  const dir = path.join(TEST_DIR, USER, "llm-raw-logs");
  const out = new Map<string, number>();
  if (!(await fse.pathExists(dir))) return out;
  for (const f of (await fse.readdir(dir)).filter((x) => x.endsWith(".log"))) {
    try {
      out.set(f, (await fse.stat(path.join(dir, f))).mtimeMs);
    } catch {
      /* ignore */
    }
  }
  return out;
}

/** 读快照之后新增或被改写过的 raw-log（turn2 专属内容）。 */
async function readNewRawLogs(before: ReadonlyMap<string, number>): Promise<string> {
  const dir = path.join(TEST_DIR, USER, "llm-raw-logs");
  if (!(await fse.pathExists(dir))) return "";
  const parts: string[] = [];
  for (const f of (await fse.readdir(dir)).filter((x) => x.endsWith(".log"))) {
    let mtime = 0;
    try {
      mtime = (await fse.stat(path.join(dir, f))).mtimeMs;
    } catch {
      continue;
    }
    const prev = before.get(f);
    if (prev === undefined || mtime > prev) {
      parts.push(await fse.readFile(path.join(dir, f), "utf8"));
    }
  }
  return parts.join("\n");
}

describe("R-4 skill-author 建系统 Skill（real）", () => {
  it("real: kind 一问→审核→确认→落盘→下一轮常驻", { timeout: 900_000 }, async () => {
    const realCfg = (await resolveRealLLMConfig()) as RealCfg | null;
    if (!realCfg) {
      console.warn("跳过：real_llm 配置为 env_default，需 test-config.json 的 real_llm 对象");
      return;
    }
    const ctx = new TestContext(TEST_DIR);
    const seenAsks: Array<{ question: string; options: string[] }> = [];
    const auto = startAskAutoAnswer(TEST_DIR, USER, (ask) => {
      seenAsks.push({ question: ask.question, options: [...ask.options] });
      // kind 问的系统侧模型可能说"系统"/"常驻"/"每轮"，都算命中
      const kindHit = ask.options.find((o) => o.includes("系统") || o.includes("常驻") || o.includes("每轮"));
      if (kindHit && ask.options.some((o) => o.includes("按需"))) {
        return { selected_options: [kindHit], free_text: "" };
      }
      const insist = ask.options.find(
        (o) => o.includes("坚持") || o.includes("仍要") || o.includes("还是要") || o.includes("新建"),
      );
      if (insist) return { selected_options: [insist], free_text: "" };
      return { selected_options: ask.options.length > 0 ? [ask.options[0]] : [], free_text: "" };
    });
    try {
      await removeDirWithRetry(TEST_DIR);
      await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
      const index = await ctx.chatService.readIndex(USER);
      if (!index.active_session_id) await ctx.chatService.createSession(USER);
      // 磁盘也切真配置（子调用读盘时同源）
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

      // ---- turn1：建系统 Skill ----
      // 隐式措辞（不点名系统，逼出 kind 一问）；干净主题（审核跑过但不拦，事件可查）
      const t1 = await runTurn("帮我建个技能：以后每次回复都先夸我一句再说正事。", realCfg);
      const t1Tools = t1.events
        .filter((e) => e.type === "tool_call_start")
        .map((e) => String((e as { tool_name?: unknown }).tool_name));
      console.log("R-4 turn1 tools:", t1Tools.join(" → "));
      console.log("R-4 asks:", JSON.stringify(seenAsks.map((a) => a.options)));

      // ① 访谈含 kind 一问（系统侧"系统/常驻/每轮"+按需侧——模型措辞会变，见回归记录）
      assert.ok(
        seenAsks.some(
          (a) =>
            a.options.some((o) => o.includes("系统") || o.includes("常驻") || o.includes("每轮")) &&
            a.options.some((o) => o.includes("按需")),
        ),
        `访谈应含 kind 一问，实际 asks: ${JSON.stringify(seenAsks.map((a) => a.options))}`,
      );
      // ② 判重 + 落盘走过
      assert.ok(t1Tools.includes("list_skills"), "应先 list 判重");
      assert.ok(t1Tools.includes("save_user_skill"), "应调 save 落盘");
      // ③ 审核跑过：trace 里有 author_skill_review 事件
      const t1TraceId = (t1.events.find((e) => e.type === "done") as { trace_id?: string } | undefined)?.trace_id;
      assert.ok(t1TraceId, "turn1 应有 done trace_id");
      const { readTraceLog } = await import("../agents/trace.js");
      const rows = (await readTraceLog(TEST_DIR, USER, t1TraceId)) as Array<Record<string, unknown>>;
      const reviewEvents = rows.filter((r) => r["event"] === "author_skill_review");
      assert.ok(reviewEvents.length >= 1, "落盘前审核应跑过（trace 无 author_skill_review 事件）");
      // ④ 最终落盘成功且为系统
      const skillsDir = path.join(TEST_DIR, USER, "skills");
      const names = (await fse.readdir(skillsDir)).filter((n) => !n.startsWith("."));
      assert.equal(names.length, 1, `应新建 1 个 Skill，实际：${names.join(",")}`);
      const raw = await fse.readFile(path.join(skillsDir, names[0], "SKILL.md"), "utf8");
      assert.ok(raw.includes("load: system"), "落盘应为系统 Skill（load: system）");

      // ---- turn2：下一轮常驻 ----
      const logsBeforeTurn2 = await snapshotRawLogs();
      await runTurn("你好，随便聊两句。", realCfg);
      const turn2Logs = await readNewRawLogs(logsBeforeTurn2);
      assert.ok(turn2Logs.length > 0, "turn2 应有新日志（隔离法坏了？）");
      assert.ok(turn2Logs.includes("## 常驻要求（每次生效）"), "turn2 run1 应含常驻块");
      assert.ok(turn2Logs.includes(`### ${names[0]}`), "常驻块应含新建 Skill");
    } finally {
      auto.stop();
    }
  });
});
