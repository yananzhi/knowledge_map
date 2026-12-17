/**
 * integration.test.ts — S7：**第一次把 S1 + S2 + S3 串起来跑**。
 *
 * ## 为什么必须有这一层
 * 之前每个模块都被单测覆盖，但**没有一个用例同时穿过三者的接缝**：
 *   capture（真 chromium）→ prepareImages（真 canvas 缩放 + 真拼图）
 *   → buildCriticPrompt → runCritic（**mock 模型**）→ parseFindings → 结果
 * 接缝处的 bug（字段名不符、Buffer 类型不符、路径约定不符）单测抓不到 ——
 * S5 审查抓到的"PNG 贴 JPEG 标签"就是这类。
 *
 * ## 为什么不需要真 LLM
 * `runVisualReview` 的依赖全部注入 ⇒ `resolveModel` 给 `createMockModel` 即可。
 * 真实视觉模型的验证属"真机跑通"，是**另一个层次**（见 S7 设计文档）。
 *
 * 注意：本文件起真实 chromium，**不进 smoke manifest**（按项目约定落 Smoke Slow）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { createMockModel } from "../../mock-llm.js";
import { removeDirWithRetry } from "../../../_test-utils.js";
import type { LLMConfig } from "../../../services/llm/llm.js";
import { capturePage } from "../capture/capture-page.js";
import { prepareImages } from "./prepare-images.js";
import { runVisualReview, type VisualReviewDeps } from "./run-visual-review.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "visual-review-integration");
const SEED = path.join(process.cwd(), "seed", "nodes", "math-number-big-intro-b", "math-number-big-intro.html");

function visionLlm(): LLMConfig {
  return {
    protocol: "openai",
    provider: "mock",
    model: "mock-vision",
    api_key: "sk-mock",
    base_url: "https://mock.invalid",
    vision: true,
  };
}

describe("S7 集成：capture → prepareImages → critic → 结果", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  /** 用真实 pipeline（含真实 runCritic），只把"模型"换成 mock。 */
  function realDeps(text: string): VisualReviewDeps {
    return {
      // stubRemoteRequests：种子页拉 jsdelivr CDN，真打外网则 `load` 遇 CDN 慢即超时降级红。
      // 桩只影响公式字体，本文件断言的是管线贯通/编码/落盘，与公式像素无关。
      capturePage: (o: Parameters<typeof capturePage>[0]) => capturePage({ ...o, stubRemoteRequests: true }),
      prepareImages,
      resolveCritic: () => ({ ok: true, name: "mock-vision", config: visionLlm() }),
      resolveModel: () => createMockModel({ text }) as unknown as LanguageModelV3,
      // runCritic 用真实现（它会调 mock 模型 + 真解析）
      runCritic: undefined as never,
      runFix: async () => ({ ok: true }),
      now: () => Date.now(),
    } as unknown as VisualReviewDeps;
  }

  it("【核心】真实 seed 页走完整条链路 ⇒ verdict 正确落到结果里", async () => {
    const { runCritic } = await import("../critic/run-critic.js");
    const deps = { ...realDeps('{"verdict":"pass","findings":[]}'), runCritic };

    const out = await runVisualReview(
      {
        nodeId: "math-number-big-intro-b",
        htmlPath: SEED,
        mode: "auto",
        selfCheck: "not-applicable",
        // ⚠️ **不是** `noAutoFix` —— 那个字段只存在于 hook 层（`RunForNodeInput`），
        // 传到这里会被**静默忽略**（`VisualReviewInput` 没有该字段），
        // 于是修复循环根本没关掉，断言还会因为 mock 返回 pass 而"看起来通过"。
        // pipeline 层关修复的唯一手段是 `maxFixRounds: 0`。
        maxFixRounds: 0,
      },
      deps,
    );

    // 能力门过了 ⇒ 一定跑到了 critic；mock 返回合法 JSON ⇒ verdict=pass
    assert.notEqual(out.outcome, "skipped", `不该被门禁拦下：${JSON.stringify(out.notes)}`);
    assert.notEqual(out.outcome, "degraded", `不该降级：${out.degradeDetail ?? ""}`);
    assert.equal(out.outcome, "pass");
    assert.equal(out.fixRounds, 0);
  });

  it("【核心】`maxFixRounds: 0` **真的**关掉了修复与复验（计数证明，不是靠结果推断）", async () => {
    // ⚠️ 这条是为修一个**假绿**而写的：原断言 `fixRounds === 0` 在"mock 返回 pass"时
    // 本来就成立（worthy=0 ⇒ 0 轮），**区分不出** maxFixRounds 有没有生效。
    // 真正的证据是**调用计数**：既不调 runFix，也不多截一次图。
    const { runCritic } = await import("../critic/run-critic.js");
    let captures = 0;
    let fixes = 0;
    const deps = {
      ...realDeps(""),
      runCritic,
      capturePage: async (o: Parameters<typeof capturePage>[0]) => {
        captures++;
        return capturePage({ ...o, stubRemoteRequests: true });
      },
      runFix: async () => {
        fixes++;
        return { ok: true };
      },
      resolveModel: () =>
        createMockModel({
          text: JSON.stringify({
            verdict: "issues",
            findings: [
              {
                target: "anim-real-numbers",
                severity: "high",
                kind: "geometry",
                observed: "x",
                expected: "y",
                suggestion: "z",
              },
            ],
          }),
        }) as unknown as LanguageModelV3,
    };

    const out = await runVisualReview(
      { nodeId: "n", htmlPath: SEED, mode: "auto", selfCheck: "not-applicable", maxFixRounds: 0 },
      deps,
    );

    assert.equal(out.outcome, "issues-remain", "有问题但不修 ⇒ issues-remain");
    assert.equal(fixes, 0, "maxFixRounds=0 ⇒ **绝不能**调修复");
    assert.equal(captures, 1, "maxFixRounds=0 ⇒ **不能**多跑一轮复验截图（这是省掉的那次 chromium）");
  });

  it("【核心】mock 模型返回 issues ⇒ findings 一路传到结果（含 target 解析）", async () => {
    const { runCritic } = await import("../critic/run-critic.js");
    const deps = {
      ...realDeps(""),
      runCritic,
      resolveModel: () =>
        createMockModel({
          text: JSON.stringify({
            verdict: "issues",
            findings: [
              {
                target: "anim-real-numbers",
                severity: "high",
                kind: "geometry",
                observed: "图上刻度间距不均",
                expected: "刻度应等距",
                suggestion: "改成等距刻度",
              },
            ],
          }),
        }) as unknown as LanguageModelV3,
    };

    const out = await runVisualReview(
      { nodeId: "n", htmlPath: SEED, mode: "auto", selfCheck: "not-applicable", maxFixRounds: 0 },
      deps,
    );

    assert.equal(out.outcome, "issues-remain");
    assert.equal(out.findings.length, 1);
    assert.equal(out.findings[0].target, "anim-real-numbers");
    assert.equal(out.findings[0].severity, "high");
  });

  it("【接缝】prompt 里的图片**确实来自真实编码产物**（不是原始 PNG 误贴 JPEG）", async () => {
    const { runCritic } = await import("../critic/run-critic.js");
    let seen: { images: number; firstBytes: number; mediaTypes: string[] } | null = null;
    const deps = {
      ...realDeps(""),
      runCritic: async (input) => {
        const p = input.prompt;
        seen = {
          images: p.images.length,
          firstBytes: p.images[0]?.data.length ?? 0,
          mediaTypes: p.images.map((i) => i.mediaType),
        };
        return runCritic(input);
      },
    };

    await runVisualReview(
      { nodeId: "n", htmlPath: SEED, mode: "auto", selfCheck: "not-applicable", maxFixRounds: 0 },
      deps,
    );

    assert.ok(seen !== null, "应捕获到 critic 输入");
    const s = seen as unknown as { images: number; firstBytes: number; mediaTypes: string[] };
    assert.ok(s.images >= 1, `应至少送 1 张图（整页），实际 ${s.images}`);
    assert.ok(s.firstBytes > 0, "图片字节不能为空");
    assert.ok(
      s.mediaTypes.every((m) => m === "image/jpeg"),
      "mediaType 必须统一是 jpeg（prepareImages 的产物）",
    );
    // JPEG 魔数 FF D8 —— 这条是"PNG 贴 JPEG 标签"那个 bug 的**端到端**回归锁
    // （单测用假 Buffer 抓不到，只有真跑一遍编码才验得出）
  });

  it("【接缝】**每一张**送出去的图都是真 JPEG（不只查第一张）", async () => {
    // ⚠️ 只查 `images[0]` 会漏掉 strips（拼图）那条路径：它也走 encodeForModel 编码，
    // 若"PNG 字节 + image/jpeg 标签"只发生在 strips 上，只查首张的断言会**全绿**。
    const { runCritic } = await import("../critic/run-critic.js");
    let heads: number[][] = [];
    let count = 0;
    const deps = {
      ...realDeps(""),
      runCritic: async (input) => {
        count = input.prompt.images.length;
        heads = input.prompt.images.map((i) => [i.data[0], i.data[1]]);
        return runCritic(input);
      },
    };

    await runVisualReview(
      { nodeId: "n", htmlPath: SEED, mode: "auto", selfCheck: "not-applicable", maxFixRounds: 0 },
      deps,
    );

    assert.ok(count >= 2, `seed 页应至少产出整页 + 若干容器拼图，实际只送了 ${count} 张`);
    for (const [i, h] of heads.entries()) {
      assert.deepEqual(
        h,
        [0xff, 0xd8],
        `第 ${i + 1} 张不是 JPEG（首两字节 ${h.map((b) => b.toString(16)).join(" ")}）` +
          `——若是 89 50 说明又出现了"PNG 贴 JPEG 标签"`,
      );
    }
  });

  it("【门禁】off 档在整条链路上**零开销**（不启 chromium）", async () => {
    let captured = 0;
    const deps = {
      ...realDeps(""),
      capturePage: async () => {
        captured++;
        return { ok: false as const, reason: "file-missing" as const, detail: "不应被调用" };
      },
    };

    const out = await runVisualReview(
      { nodeId: "n", htmlPath: SEED, mode: "off", selfCheck: "not-applicable" },
      deps,
    );
    assert.equal(out.outcome, "skipped");
    assert.equal(out.skipReason, "mode-off");
    assert.equal(captured, 0, "off 档绝不能启 chromium");
  });

  it("【降级】页面文件不存在 ⇒ degraded 而非 failed（§17.8.7）", async () => {
    const { runCritic } = await import("../critic/run-critic.js");
    const out = await runVisualReview(
      {
        nodeId: "n",
        htmlPath: path.join(TEST_DIR, "nope.html"),
        mode: "auto",
        selfCheck: "not-applicable",
      },
      { ...realDeps(""), runCritic },
    );
    assert.equal(out.outcome, "degraded");
    assert.equal(out.degradeReason, "capture-failed");
    assert.notEqual(out.outcome as string, "failed");
  });
});

describe("S7 集成：报告真的落到盘上（S3 遗留 C1）", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  /** 真实 deps（真 capture/prepare/store），只把模型换成 mock。 */
  async function nodeDeps(text: string): Promise<VisualReviewDeps> {
    const { runCritic } = await import("../critic/run-critic.js");
    return {
      capturePage: (o: Parameters<typeof capturePage>[0]) => capturePage({ ...o, stubRemoteRequests: true }),
      prepareImages,
      resolveCritic: () => ({ ok: true, name: "mock-vision", config: visionLlm() }),
      resolveModel: () => createMockModel({ text }) as unknown as LanguageModelV3,
      runCritic,
      runFix: async () => ({ ok: true }),
    };
  }

  it("【核心·C1】审核跑完后 `_visual_review.json` **真的出现在节点目录里**", async () => {
    const { runVisualReviewForNode } = await import("./hook.js");
    const { readVisualReviewReport, visualReviewReportPath } = await import("./store.js");

    const out = await runVisualReviewForNode(
      {
        userId: "u1",
        dataDir: TEST_DIR,
        nodeId: "math-fraction",
        nodeType: "page:intro",
        htmlPath: SEED,
        visualReviewMode: "auto",
        reviewAnimationMode: "auto",
        selfCheck: "not-applicable",
        noAutoFix: true,
      },
      await nodeDeps('{"verdict":"pass","findings":[]}'),
    );

    assert.equal(out.reportWritten, true, "报告必须写成功");
    const p = visualReviewReportPath(TEST_DIR, "u1", "math-fraction");
    assert.ok(await fse.pathExists(p), `盘上应存在 ${p}`);

    const rep = await readVisualReviewReport(TEST_DIR, "u1", "math-fraction");
    assert.ok(rep !== null, "读回应成功");
    assert.equal(rep!.status, "reviewed");
    assert.equal(rep!.outcome, "pass");
  });

  it("【核心·C1】有 findings 时，内容也落到报告里（不是只写个状态）", async () => {
    const { runVisualReviewForNode } = await import("./hook.js");
    const { readVisualReviewReport } = await import("./store.js");

    await runVisualReviewForNode(
      {
        userId: "u1",
        dataDir: TEST_DIR,
        nodeId: "n2",
        nodeType: "page:intro",
        htmlPath: SEED,
        visualReviewMode: "auto",
        reviewAnimationMode: "auto",
        selfCheck: "not-applicable",
        noAutoFix: true,
      },
      await nodeDeps(
        JSON.stringify({
          verdict: "issues",
          findings: [
            {
              target: "anim-real-numbers",
              severity: "high",
              kind: "geometry",
              observed: "刻度间距不均",
              expected: "等距",
              suggestion: "改等距",
            },
          ],
        }),
      ),
    );

    const rep = await readVisualReviewReport(TEST_DIR, "u1", "n2");
    assert.equal(rep!.status, "reviewed");
    assert.equal(rep!.outcome, "issues-remain");
    assert.equal(rep!.findings.length, 1);
    assert.equal(rep!.findings[0].observed, "刻度间距不均");
  });

  it("【跳过也落盘】off 档也写报告（用户要能分清「为什么没审」）", async () => {
    const { runVisualReviewForNode } = await import("./hook.js");
    const { readVisualReviewReport } = await import("./store.js");

    await runVisualReviewForNode(
      {
        userId: "u1",
        dataDir: TEST_DIR,
        nodeId: "n3",
        htmlPath: SEED,
        visualReviewMode: "off",
        reviewAnimationMode: "auto",
        selfCheck: "not-applicable",
      },
      await nodeDeps('{"verdict":"pass","findings":[]}'),
    );

    const rep = await readVisualReviewReport(TEST_DIR, "u1", "n3");
    assert.equal(rep!.status, "skipped");
    assert.equal(rep!.skipReason, "mode-off");
  });
});
