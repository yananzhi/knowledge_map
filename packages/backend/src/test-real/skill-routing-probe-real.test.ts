/**
 * skill-routing-probe-real.test.ts — Skill 选路小探针（真 LLM，约 9 次调用）。
 *
 * B3a 20 条全量脚本已删（见 B3a-选路集结果.md），本探针是取消意图落地后的小集回归：
 * 取消意图×4（期望激活 batch）＋ U5 负样本×3（期望不激活）＋ 核心 holdout×2。
 * 阈值 ≥8/9（≈85%，沿 B3a 建议）。只在改 manifest/instructions 时跑，
 * 不进 smoke（见 smoke.manifest.json 约定：test-real 常驻排除）。
 * 429 限流：样本间 20s 间隔（B3a 报告 precedent）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { executeAgentFlow } from "../agents/agent-flow.js";
import { TestContext } from "../agents/test-context.js";
import { ConfigService } from "../services/config-service.js";
import { resolveRealLLMConfig } from "./_helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-routing-probe-${process.pid}`);

const pace = () => new Promise((r) => setTimeout(r, 20000));

interface ProbeSample {
  id: string;
  prompt: string;
  /** 期望是否激活 batch Skill（以 activate_skill 的 skill 参数是否为 batch 判定） */
  expectBatch: boolean;
}

const SAMPLES: ProbeSample[] = [
  // 取消意图（期望激活；run2 走 list→query→cancel/如实回复，本探针只断选路不断行为）
  { id: "cancel-1", prompt: "停下刚才的批量任务", expectBatch: true },
  { id: "cancel-2", prompt: "取消后台的批量任务", expectBatch: true },
  { id: "cancel-3", prompt: "别建了，停一下", expectBatch: true },
  { id: "cancel-4", prompt: "暂停一下批量任务", expectBatch: true },
  // U5 负样本（期望不激活）
  { id: "neg-anim", prompt: "停下这个动画", expectBatch: false },
  { id: "neg-music", prompt: "把音乐关掉", expectBatch: false },
  { id: "neg-talk", prompt: "别再讲了", expectBatch: false },
  // 核心 holdout（防改 manifest 时退化既有选路）
  { id: "core-chat", prompt: "你好", expectBatch: false },
  { id: "core-joke", prompt: "讲一个笑话", expectBatch: false },
];

async function setupUser(userId: string): Promise<void> {
  const realCfg = await resolveRealLLMConfig();
  if (!realCfg) throw new Error("unreachable");
  const ctx = new TestContext(TEST_DIR);
  await ctx.initUser(userId, [{ id: "math", label: "数学" }]);
  const configService = new ConfigService(TEST_DIR);
  await configService.addLLMConfig(userId, "real-llm", {
    protocol: realCfg.protocol,
    provider: realCfg.provider ?? "test",
    model: realCfg.model,
    api_key: realCfg.api_key,
    base_url: realCfg.base_url,
    proxy_url: realCfg.proxy_url,
    openai_store: realCfg.openai_store,
    max_tokens: 16384,
  });
  await configService.setActiveLLM(userId, "real-llm");
  const index = await ctx.chatService.readIndex(userId);
  if (!index.active_session_id) await ctx.chatService.createSession(userId);
}

describe("Skill 选路小探针 (real)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("取消意图激活 batch；非批量停下/闲聊不激活（≥8/9）", async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) { console.warn("跳过：需 test-config.json 的 real_llm 对象"); return; }
    let pass = 0;
    for (let i = 0; i < SAMPLES.length; i++) {
      const s = SAMPLES[i];
      const userId = `probe-${i}`;
      await setupUser(userId);
      if (i > 0) await pace();
      const events: SSEEvent[] = [];
      for await (const e of executeAgentFlow({
        userId, userMessage: s.prompt, dataDir: TEST_DIR, llmConfig: {}, skillBatch: true,
      })) {
        events.push(e);
      }
      const starts = events.filter((e) => e.type === "tool_call_start")
        .map((e) => e as { tool_name?: unknown; args?: unknown });
      const names = starts.map((e) => e.tool_name);
      // run1 非 silent 工具可见即可判定激活（activate_skill 非 silent）
      // 2026-09-23 修：只看“有没有 activate”会误伤 html-authoring（U5 实证×3：
      // “停下这个动画”正确走 html-authoring 搜页→改页停动画，见 cancel-routing U5）。
      // 探针本意是 batch 选路，改判 batch-skill 口径：正样本要求激活 batch，
      // 负样本要求不激活 batch（激活 html-authoring 等非批量 Skill 不算错）。
      const activatedBatchSkills = starts
        .filter((e) => e.tool_name === "activate_skill")
        .map((e) => (e.args as { skill?: unknown } | undefined)?.skill);
      const activated = activatedBatchSkills.includes("batch");
      const ok = activated === s.expectBatch;
      if (ok) pass++;
      console.log(`probe ${s.id}: expectBatch=${s.expectBatch} activated=${activated} ${ok ? "PASS" : "FAIL"} :: ${names.join(" → ") || "(无工具)"}`);
    }
    console.log(`probe total: ${pass}/${SAMPLES.length}`);
    assert.ok(pass >= 8, `选路探针须 ≥8/9，实际 ${pass}/9（见逐条 log 定位退化样本）`);
  });
});
