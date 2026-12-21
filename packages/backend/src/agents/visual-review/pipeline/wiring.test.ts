/**
 * wiring.test.ts — S4：接线层的静态与行为保证。
 *
 * 本文件锁住三条**只在真实路径上才会暴露**的结论：
 *  1. `agent-flow` 的视觉审核门**只读注入的钩子**，不含 `introGenerationMode === "single-file"`
 *     （§17.8.3：既有校验门在默认 `simple` 下恒假，照抄会让功能静默失效）
 *  2. 钩子缺席时**零开销**（不读 config、不开浏览器）
 *  3. 钩子内部任何异常都不得冒到页面生成结果上（§17.8.7）
 *
 * 用源码断言 + 行为断言两种手段：前者锁"门写错了没"，后者锁"跑起来对不对"。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../../../_test-utils.js";
import { buildProductionDeps } from "./production-deps.js";
import { runVisualReviewForNode } from "./hook.js";
import { readVisualReviewReport } from "./store.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "visual-review-wiring");
const SRC = path.join(process.cwd(), "src");

async function readSource(rel: string): Promise<string> {
  return fse.readFile(path.join(SRC, rel), "utf-8");
}

describe("wiring / 门禁不得照抄 single-file 门（§17.8.3）", () => {
  it("【核心】agent-flow 的视觉审核块不含 introGenerationMode 门", async () => {
    const src = await readSource("agents/agent-flow.ts");
    // 用**带编号**的标记定位：光"视觉审核后置钩子"在文件顶部的 import 注释里也出现，
    // 用宽标记会切错块（这条断言自己踩过一次）
    const marker = "视觉审核后置钩子（S4.1）";
    const idx = src.indexOf(marker);
    assert.ok(idx > 0, `agent-flow 应含 ${marker} 块`);
    const block = src.slice(idx, idx + 3_000);
    // ⚠️ 块内**允许**出现 introGenerationMode —— S4.6 要据它传 `generationPath`
    // （告诉 critic 页面出自哪条路径，§17.8.9）。禁止的是**拿它当门禁**。
    assert.ok(
      !/if\s*\([^)]*introGenerationMode/.test(block),
      "不得把 introGenerationMode 写进 if 条件——默认 simple 会让功能静默失效",
    );
    assert.ok(
      !/&&\s*input\.introGenerationMode/.test(block),
      "不得用 && 把 introGenerationMode 混进门禁条件",
    );
    assert.match(block, /input\.visualReview !== undefined/, "门应只看钩子是否注入");
    // 反过来确认合法用法还在（否则 S4.6 的上下文透传就丢了）
    assert.match(block, /generationPath/, "应据生成模式透传 generationPath（S4.6）");
  });

  it("【核心】既有 HTML 校验门仍保留 single-file 条件（不得被本次改动顺手删掉）", async () => {
    const src = await readSource("agents/agent-flow.ts");
    assert.match(
      src,
      /input\.introGenerationMode === "single-file" && updatedNodes\.length > 0/,
      "原有校验门的行为必须保持不变（那是另一件事的语义）",
    );
  });

  it("hook 的决策接口里没有 introGenerationMode 字段（注释里解释它是允许的）", async () => {
    const src = await readSource("agents/visual-review/pipeline/hook.ts");
    // 只查**接口定义**，不查整个文件：文件头有解释性注释提到它（那是有价值的，
    // 正是不该照抄的理由），禁掉会把"写清原因"也一并禁掉。
    const start = src.indexOf("export interface HookDecisionInput");
    const end = src.indexOf("}", start);
    assert.ok(start > 0 && end > start, "应能找到 HookDecisionInput");
    const iface = src.slice(start, end);
    assert.ok(!/intro/i.test(iface), "决策输入不得含 intro_generation_mode");
    assert.match(iface, /visualReviewMode/);
    assert.match(iface, /reviewAnimationMode/);
    assert.match(iface, /nodeType/);
    assert.match(iface, /selfCheck/);
  });

  it("【核心】不得用「有没有 animation-container」决定是否截图（§17.8.8）", async () => {
    const src = await readSource("agents/visual-review/pipeline/hook.ts");
    const idx = src.indexOf("decideHook");
    const block = src.slice(idx, src.indexOf("// 并发控制"));
    assert.ok(
      !/animation-container|containerCount|hasContainer/i.test(block),
      "容器有无只该决定是否跑「动画专项清单」，不该决定是否截图",
    );
  });

  it("store.ts 不再声称存在不存在的 debug API（S3 遗留 C2）", async () => {
    const src = await readSource("agents/visual-review/pipeline/store.ts");
    assert.ok(
      !/\+ debug API/.test(src),
      "该 API 不存在；注释不得说谎（要么补 API，要么改注释）",
    );
    assert.match(src, /S4/, "应说明真实消费方在 S4 接线后出现");
  });
});

describe("wiring / S6.2 变体必须真的被喂进 env（防「字段加了但没接线」）", () => {
  it("【核心】agent-flow 每个 `runNEnv = {` 构造点都必须填 visualReviewMode", async () => {
    // 背景：S6.2 给 `SkillRunEnv` 加了 `visualReviewMode`，变体的 `when` 只看它。
    // 但**构造点漏填** ⇒ 生产里恒为 undefined ⇒ 变体永不触发。
    // 而单测是自己构造 env 调 `resolveRunNVariants` 的，**完全抓不到**这个缺口。
    // 这条静态断言就是为那一类缺口设的。
    const src = await readSource("agents/agent-flow.ts");
    const blocks = src.split("runNEnv = {").slice(1);
    assert.ok(blocks.length >= 1, "应能找到 runNEnv 构造点");
    for (const [i, b] of blocks.entries()) {
      const body = b.slice(0, b.indexOf("}"));
      assert.match(
        body,
        /visualReviewMode/,
        `第 ${i + 1} 个 runNEnv 构造点漏填 visualReviewMode ⇒ visual-self-check 变体永不触发`,
      );
    }
  });

  it("构造点数量与已填数量一致（防止新增构造点后忘填）", async () => {
    const src = await readSource("agents/agent-flow.ts");
    const sites = (src.match(/runNEnv = \{/g) ?? []).length;
    const filled = (src.match(/visualReviewMode: input\.visualReviewMode/g) ?? []).length;
    assert.equal(filled, sites, `${sites} 个构造点，只填了 ${filled} 个`);
  });

  it("变体的 when 确实读 env.visualReviewMode（不是读别的字段）", async () => {
    const src = await readSource("agents/skills/html-authoring/variants.ts");
    const idx = src.indexOf('id: "visual-self-check"');
    assert.ok(idx > 0);
    const block = src.slice(idx, idx + 400);
    assert.match(block, /env\.visualReviewMode/, "必须读该字段");
    // P2：互斥排除现读 `env.reviewAnimationMode !== "always"`（不再限定 single-file，
    // 见 viz-intent-requirement.test.ts 的行为用例）。
    assert.match(block, /env\.reviewAnimationMode/, "须保留与 always-review 的互斥");
  });
});
describe("wiring / S4.2 批量挂载点的契约", () => {
  it("【核心】钩子挂在 writeBatch **之后**（审核的才是最终落盘内容）", async () => {
    const src = await readSource("agents/orchestrator/orchestrator.ts");
    const idx = src.indexOf("视觉审核（S4.2）");
    assert.ok(idx > 0, "orchestrator 应含 S4.2 视觉审核块");
    const before = src.slice(Math.max(0, idx - 600), idx);
    assert.match(before, /writeBatch/, "钩子必须在 writeBatch 之后");
  });

  it("【核心】审核失败**不得**改批次终态（§17.8.7）", async () => {
    const src = await readSource("agents/orchestrator/orchestrator.ts");
    const idx = src.indexOf("视觉审核（S4.2）");
    const block = src.slice(idx, idx + 1_600);
    assert.match(block, /catch/, "必须有 try/catch 兜住");
    assert.ok(
      !/status\s*=\s*"failed"/.test(block),
      "审核块内不得把任务改成 failed——页面既然生成成功就不该因审核基础设施失败而失败",
    );
    assert.match(block, /endStatus === "completed"/, "只对已完成的任务做审核");
  });

  it("【S4 审查 #3】批量审核文本必须**进任务报告**（不能只写 trace 的字符数）", async () => {
    // 当时的问题是：钩子挂了、报告写了，但 orchestrator 只取 `text.length` 写 trace，
    // `result.report` 未追加 ⇒ **findings 对用户与 planner 完全不可见**，等于没产出。
    const src = await readSource("agents/orchestrator/orchestrator.ts");
    const idx = src.indexOf("视觉审核（S4.2）");
    const block = src.slice(idx, idx + 2_600);
    assert.match(block, /result\s*=\s*\{[^}]*report\s*:/s, "必须把审核文本并进 result.report");
    assert.match(block, /reviewTexts\.join/, "应是多节点文本合并，而不是只留最后一个");
    assert.match(block, /withBatchWrite/, "回写要另起一次写（不能持着批次锁跑完审核）");
  });

  it("【S4 审查 #5a】批量取消要如实标注，不得记成「错误」", async () => {
    const src = await readSource("agents/orchestrator/orchestrator.ts");
    const idx = src.indexOf("视觉审核（S4.2）");
    const block = src.slice(idx, idx + 2_600);
    assert.match(block, /aborted/, "事件里要有 aborted 位");
  });

  it("不得挂在 prebuild-followup（§17.8.1：fire-and-forget + 可能跑在批次终态之后）", async () => {    const src = await readSource("agents/prebuild-followup.ts").catch(() => "");
    if (src.length > 0) {
      assert.ok(
        !/visualReview|runVisualReview/.test(src),
        "prebuild-followup 是 void fire-and-forget，挂那里会与批次终态竞态",
      );
    }
    const orch = await readSource("agents/orchestrator/orchestrator.ts");
    assert.match(orch, /toolCtx\.visualReview/, "应通过 toolCtx 注入（组合根提供实现）");
  });
});

describe("wiring / 生产依赖组装", () => {
  it("resolveCritic 在没有任何视觉模型时返回不可用（不抛）", () => {
    const deps = buildProductionDeps({ llmSource: { llms: {}, visualReviewLlm: undefined }, runFix: async () => ({ ok: true }) });
    const r = deps.resolveCritic();
    assert.equal(r.ok, false);
  });

  it("runFix 抛错被转成 {ok:false}（不让异常冒到 pipeline）", async () => {
    const deps = buildProductionDeps({
      llmSource: { llms: {}, visualReviewLlm: undefined },
      runFix: async () => {
        throw new Error("fix boom");
      },
    });
    const r = await deps.runFix("problem");
    assert.equal(r.ok, false);
    assert.match(r.ok === false ? r.detail : "", /fix boom/);
  });

  it("能力门不可用 ⇒ pipeline 在**截图之前**就返回 skipped", async () => {
    await fse.ensureDir(TEST_DIR);
    const deps = buildProductionDeps({
      llmSource: { llms: {}, visualReviewLlm: undefined },
      runFix: async () => ({ ok: true }),
    });
    const out = await runVisualReviewForNode(
      {
        userId: "u",
        dataDir: TEST_DIR,
        nodeId: "n",
        nodeType: "page:intro",
        htmlPath: path.join(TEST_DIR, "nope.html"),
        visualReviewMode: "auto",
        reviewAnimationMode: "auto",
        selfCheck: "not-applicable",
      },
      deps,
    );
    assert.equal(out.result?.outcome, "skipped");
    assert.equal(out.result?.skipReason, "critic-unavailable");
  });
});

describe("wiring / 方案一：生产路径接入自动修复", () => {
  it("主 Agent 聊天路径传 fixLlmConfig 且不再全局 noAutoFix:true", async () => {
    const route = await readSource("routes/chat-send-routes.ts");
    assert.match(route, /fixLlmConfig/, "必须把会话生效的 LLM 配置传给视觉审核钩子做自动修复");
    assert.ok(!/noAutoFix:\s*true/.test(route), "主 Agent 路径不得再禁用自动修复");
  });

  it("两条批量路径同样传 fixLlmConfig 且不再全局 noAutoFix:true", async () => {
    for (const rel of ["agents/orchestrator/unified-batch.ts", "agents/orchestrator/background-batch.ts"]) {
      const src = await readSource(rel);
      assert.match(src, /fixLlmConfig/, `${rel} 应传 fixLlmConfig（真修复实现）`);
      assert.ok(!/noAutoFix:\s*true/.test(src), `${rel} 不得再禁用自动修复`);
    }
  });
});

describe("wiring / 钩子异常的隔离", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("【核心】pipeline 内部抛错时 runVisualReviewForNode 也返回结果（除非是取消）", async () => {
    const deps = buildProductionDeps({
      llmSource: { llms: {}, visualReviewLlm: undefined },
      runFix: async () => ({ ok: true }),
    });
    const out = await runVisualReviewForNode(
      {
        userId: "u",
        dataDir: TEST_DIR,
        nodeId: "n",
        htmlPath: path.join(TEST_DIR, "missing.html"),
        visualReviewMode: "auto",
        reviewAnimationMode: "auto",
        selfCheck: "not-applicable",
      },
      deps,
    );
    // 缺文件 → 能力门先拦（没有视觉模型），两种结果都算"没审"而非抛错
    assert.ok(out.result !== undefined, "不得抛出");
  });

  it("跳过时报告仍落盘（用户能分清为什么没审）", async () => {
    const deps = buildProductionDeps({
      llmSource: { llms: {}, visualReviewLlm: undefined },
      runFix: async () => ({ ok: true }),
    });
    await runVisualReviewForNode(
      {
        userId: "u",
        dataDir: TEST_DIR,
        nodeId: "node-x",
        htmlPath: path.join(TEST_DIR, "x.html"),
        visualReviewMode: "auto",
        reviewAnimationMode: "auto",
        selfCheck: "not-applicable",
      },
      deps,
    );
    const rep = await readVisualReviewReport(TEST_DIR, "u", "node-x");
    assert.equal(rep?.status, "skipped");
  });
});
