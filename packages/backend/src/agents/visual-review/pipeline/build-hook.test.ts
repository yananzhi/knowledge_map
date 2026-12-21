/**
 * build-hook.test.ts — S5/D1：钩子组装的唯一实现。
 *
 * 这是主 Agent 与**两条批量路径**共用的组装层，所以它的行为必须被钉住：
 *  · 关掉功能 ⇒ 返回 `undefined`（调用方零开销）
 *  · 打开功能 ⇒ 返回可调用钩子；**能力门不通过时返回的是"跳过"报告文本，不抛、不启浏览器**
 *  · 批量路径只给 `nodeId` ⇒ 组装层必须自己解析 htmlPath（传空串会让截图必然失败）
 *
 * 注意：本文件**不启浏览器** —— 用例里都不配置视觉模型，
 * 于是能力门在截图之前就拦住（这正是 S3 设计的 fail-closed 路径）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../../../_test-utils.js";
import { ConfigService } from "../../../services/config-service.js";
import { findHtmlFiles, pickBoundOrDerivedPrimary } from "../../../services/map/html-files.js";
import {
  buildVisualReviewHook,
  resolveNodeHtmlPath,
  resolveNodeType,
  shouldDisableAutoFix,
} from "./build-hook.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "visual-review-build-hook");
const USER = "u1";
const NODE = "math-fraction";

/** 建一个节点目录，可选带主页面。 */
async function seedNode(withHtml: boolean): Promise<void> {
  const dir = path.join(TEST_DIR, USER, "nodes", NODE);
  await fse.ensureDir(dir);
  await fse.writeJson(path.join(dir, "node.json"), { id: NODE, label: "分数", node_type: "page:intro" });
  if (withHtml) await fse.outputFile(path.join(dir, `${NODE}.html`), "<html><body>x</body></html>");
}

async function seedContentGen(cfg: Record<string, unknown>): Promise<ConfigService> {
  const cs = new ConfigService(TEST_DIR);
  await cs.updateContentGen(USER, {
    intro_generation_mode: "simple",
    review_animation_mode: "auto",
    page_generation_style: "diagram",
    self_check_mode: "auto",
    visual_review_mode: "auto",
    ...cfg,
  } as never);
  return cs;
}

describe("build-hook / 关闭时不组装", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    await seedNode(true);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("visual_review_mode=off ⇒ undefined（调用方零开销）", async () => {
    const cs = await seedContentGen({ visual_review_mode: "off" });
    const hook = await buildVisualReviewHook({ userId: USER, dataDir: TEST_DIR, configService: cs, noAutoFix: true });
    assert.equal(hook, undefined);
  });

  it("review_animation_mode=off ⇒ 同样 undefined（决策 D-3）", async () => {
    const cs = await seedContentGen({ review_animation_mode: "off" });
    const hook = await buildVisualReviewHook({ userId: USER, dataDir: TEST_DIR, configService: cs, noAutoFix: true });
    assert.equal(hook, undefined);
  });

  it("配置读不出来 ⇒ undefined 且不抛（审核是附加能力）", async () => {
    const broken = {
      readConfig: async () => {
        throw new Error("config boom");
      },
    } as unknown as ConfigService;
    const hook = await buildVisualReviewHook({ userId: USER, dataDir: TEST_DIR, configService: broken, noAutoFix: true });
    assert.equal(hook, undefined);
  });
});

describe("build-hook / 审查修复 #2：必须尊重 primary_html_file 绑定", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  /** 建节点目录 + 若干 html + 可选绑定。 */
  async function seed(nodeId: string, files: string[], bound?: string | null): Promise<string> {
    const dir = path.join(TEST_DIR, USER, "nodes", nodeId);
    await fse.ensureDir(dir);
    await fse.writeJson(path.join(dir, "node.json"), {
      id: nodeId,
      label: "x",
      node_type: "page:intro",
      ...(bound === undefined ? {} : { primary_html_file: bound }),
    });
    for (const f of files) await fse.outputFile(path.join(dir, f), "<html><body>x</body></html>");
    return dir;
  }

  it("【核心】绑定到非 nodeId 名 / 非字母序第一的页面 ⇒ 用它（曾截错页）", async () => {
    // 旧实现用 findPrimaryHtmlFile（{nodeId}.html > 字母序第一），会挑到 a.html
    const dir = await seed("math-frac", ["a.html", "z.html"], "z.html");
    assert.equal(await resolveNodeHtmlPath(TEST_DIR, USER, "math-frac"), path.join(dir, "z.html"));
  });

  it("无绑定 ⇒ 回落派生规则（优先 {nodeId}.html）", async () => {
    const dir = await seed("math-frac", ["a.html", "math-frac.html"]);
    assert.equal(await resolveNodeHtmlPath(TEST_DIR, USER, "math-frac"), path.join(dir, "math-frac.html"));
  });

  it("无绑定且无 {nodeId}.html ⇒ 字母序第一", async () => {
    const dir = await seed("math-frac", ["b.html", "a.html"]);
    assert.equal(await resolveNodeHtmlPath(TEST_DIR, USER, "math-frac"), path.join(dir, "a.html"));
  });

  it("【边界】绑定失效（文件不在盘上）⇒ **不抛**，回落派生规则", async () => {
    const dir = await seed("math-frac", ["a.html"], "gone.html");
    assert.equal(await resolveNodeHtmlPath(TEST_DIR, USER, "math-frac"), path.join(dir, "a.html"));
  });

  it("绑定为空串 / null ⇒ 回落派生规则", async () => {
    const dir = await seed("math-frac", ["a.html"], "");
    assert.equal(await resolveNodeHtmlPath(TEST_DIR, USER, "math-frac"), path.join(dir, "a.html"));
    const dir2 = await seed("math-frac2", ["a.html"], null);
    assert.equal(await resolveNodeHtmlPath(TEST_DIR, USER, "math-frac2"), path.join(dir2, "a.html"));
  });

  it("【边界】没有任何 html ⇒ null（调用方据此返回空串、不打扰用户）", async () => {
    await seed("math-empty", []);
    assert.equal(await resolveNodeHtmlPath(TEST_DIR, USER, "math-empty"), null);
  });

  it("【边界】节点目录不存在 ⇒ null（不抛）", async () => {
    assert.equal(await resolveNodeHtmlPath(TEST_DIR, USER, "no-such-node"), null);
  });

  it("【边界】node.json 损坏 ⇒ 仍能回落派生（绑定只是来源之一，不该拖垮解析）", async () => {
    const dir = path.join(TEST_DIR, USER, "nodes", "math-bad");
    await fse.ensureDir(dir);
    await fse.writeFile(path.join(dir, "node.json"), "{ 不是合法 JSON", "utf-8");
    await fse.outputFile(path.join(dir, "a.html"), "<html></html>");
    assert.equal(await resolveNodeHtmlPath(TEST_DIR, USER, "math-bad"), path.join(dir, "a.html"));
  });

  it("【一致性】解析结果与 pickBoundOrDerivedPrimary 一致（不自己发明规则）", async () => {
    const dir = await seed("math-consist", ["a.html", "z.html"], "z.html");
    const files = await findHtmlFiles(dir);
    const expected = pickBoundOrDerivedPrimary({ primary_html_file: "z.html" }, files, "math-consist");
    assert.equal(await resolveNodeHtmlPath(TEST_DIR, USER, "math-consist"), path.join(dir, expected!));
  });
});

describe("build-hook / 审查修复 #1：没有真修复实现就绝不自动修", () => {
  it("【核心】runFix 缺席且无修复模型 ⇒ 强制禁止自动修（否则会谎报「已修复」）", () => {
    assert.equal(shouldDisableAutoFix({}), true);
    assert.equal(shouldDisableAutoFix({ noAutoFix: false }), true, "给了 noAutoFix:false 也不行——没有实现");
    assert.equal(shouldDisableAutoFix({ noAutoFix: undefined }), true);
  });

  it("给了真 runFix + 未要求禁用 ⇒ 允许自动修", () => {
    assert.equal(shouldDisableAutoFix({ runFix: async () => ({ ok: true }) }), false);
    assert.equal(shouldDisableAutoFix({ runFix: async () => ({ ok: true }), noAutoFix: undefined }), false);
  });

  it("给了真 runFix 但调用方显式 noAutoFix:true ⇒ 仍禁用", () => {
    assert.equal(shouldDisableAutoFix({ runFix: async () => ({ ok: true }), noAutoFix: true }), true);
  });

  it("【契约】真实现存在但返回失败 ⇒ 不算「没实现」（由 pipeline 走 fix-failed 降级）", () => {
    const failing = async () => ({ ok: false as const, detail: "x" });
    assert.equal(shouldDisableAutoFix({ runFix: failing }), false, "有实现就该让它跑，失败由 pipeline 处理");
  });

  it("【显式关闭】noAutoFix:true 即使给了 fixLlmConfig 也禁用（opt-out 优先）", () => {
    assert.equal(shouldDisableAutoFix({ noAutoFix: true }), true);
    assert.equal(
      shouldDisableAutoFix({
        noAutoFix: true,
        fixLlmConfig: { protocol: "openai", provider: "p", model: "m", api_key: "k", base_url: "https://x" },
      }),
      true,
    );
  });

  it("【方案一】给齐 fixLlmConfig（model/base_url/api_key）⇒ 允许自动修", () => {
    assert.equal(
      shouldDisableAutoFix({
        fixLlmConfig: { protocol: "openai", provider: "p", model: "m", api_key: "k", base_url: "https://x" },
      }),
      false,
    );
  });

  it("【方案一】注入 fixModelOverride ⇒ 允许自动修（测试/录制用）", () => {
    assert.equal(
      shouldDisableAutoFix({ fixModelOverride: {} as never }),
      false,
    );
  });

  it("fixLlmConfig 缺 key / 空模型 / 空地址 ⇒ 仍禁用自动修（不假装能修）", () => {
    for (const cfg of [
      { protocol: "openai" as const, provider: "p", model: "m", api_key: "  ", base_url: "https://x" },
      { protocol: "openai" as const, provider: "p", model: " ", api_key: "k", base_url: "https://x" },
      { protocol: "openai" as const, provider: "p", model: "m", api_key: "k", base_url: " " },
    ]) {
      assert.equal(shouldDisableAutoFix({ fixLlmConfig: cfg }), true);
    }
  });
});

describe("build-hook / 批量路径 nodeType 解析", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("从 node.json 读回 node_type（quiz/wrongbook 的分流不能因批量路径不传而失效）", async () => {
    const dir = path.join(TEST_DIR, USER, "nodes", "quiz-node");
    await fse.ensureDir(dir);
    await fse.writeJson(path.join(dir, "node.json"), {
      id: "quiz-node",
      label: "测验",
      node_type: "page:quiz",
    });
    assert.equal(await resolveNodeType(TEST_DIR, USER, "quiz-node"), "page:quiz");
  });

  it("node.json 缺失 / 无 node_type ⇒ undefined（不抛）", async () => {
    assert.equal(await resolveNodeType(TEST_DIR, USER, "no-such-node"), undefined);
    const dir = path.join(TEST_DIR, USER, "nodes", "bare-node");
    await fse.ensureDir(dir);
    await fse.writeJson(path.join(dir, "node.json"), { id: "bare-node", label: "x" });
    assert.equal(await resolveNodeType(TEST_DIR, USER, "bare-node"), undefined);
  });
});

describe("build-hook / 打开时可调用且不启浏览器", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    await seedNode(true);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("未配置视觉模型 ⇒ 返回可调用钩子", async () => {
    const cs = await seedContentGen({});
    const hook = await buildVisualReviewHook({ userId: USER, dataDir: TEST_DIR, configService: cs, noAutoFix: true });
    assert.equal(typeof hook, "function");
  });

  it("【关键】能力门不通过 ⇒ 返回**跳过报告文本**（不抛、不启浏览器）", async () => {
    const cs = await seedContentGen({});
    const hook = (await buildVisualReviewHook({ userId: USER, dataDir: TEST_DIR, configService: cs, noAutoFix: true }))!;
    const text = await hook({ nodeId: NODE, htmlPath: path.join(TEST_DIR, USER, "nodes", NODE, `${NODE}.html`) });
    assert.ok(text.length > 0, "应给出可读的跳过说明，而不是空串");
    assert.match(text, /视觉审核/);
    // 没有视觉模型时门禁在截图之前拦住 ⇒ 这里能返回就证明没启浏览器
  });

  it("【关键·D1】批量路径只给 nodeId ⇒ 组装层自己解析 htmlPath", async () => {
    const cs = await seedContentGen({});
    const hook = (await buildVisualReviewHook({ userId: USER, dataDir: TEST_DIR, configService: cs, noAutoFix: true }))!;
    // 不传 htmlPath（模拟 orchestrator 的调用契约）
    const text = await hook({ nodeId: NODE });
    assert.ok(text.length > 0, "解析出 htmlPath 后应能正常走到能力门并给出报告");
  });

  it("节点目录不存在 ⇒ 返回空串（没什么可审的，不打扰用户）", async () => {
    const cs = await seedContentGen({});
    const hook = (await buildVisualReviewHook({ userId: USER, dataDir: TEST_DIR, configService: cs, noAutoFix: true }))!;
    const text = await hook({ nodeId: "no-such-node" });
    assert.equal(text, "");
  });

  it("节点存在但**没有主页面** ⇒ 也返回空串", async () => {
    await fse.remove(path.join(TEST_DIR, USER, "nodes", NODE, `${NODE}.html`));
    const cs = await seedContentGen({});
    const hook = (await buildVisualReviewHook({ userId: USER, dataDir: TEST_DIR, configService: cs, noAutoFix: true }))!;
    const text = await hook({ nodeId: NODE });
    assert.equal(text, "");
  });
});
