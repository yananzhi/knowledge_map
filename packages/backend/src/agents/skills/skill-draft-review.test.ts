/**
 * skill-draft-review.test.ts — 草稿审核服务单测（重构 S15，mock LLM）。
 *
 * 覆盖：prompt 形状 + 四节输出解析 + 冲突对清洗/影响面过滤 + 空输入 +
 * 超长截断 + 非 JSON/非法形状/模型抛错 fail-open（空结论 + error）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createMockModel } from "../mock-llm.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import {
  REVIEW_MAX_DRAFT_CHARS,
  REVIEW_MAX_EXISTING_CHARS,
  REVIEW_MAX_EXISTING_COUNT,
  buildReviewPrompt,
  parseReviewJson,
  reviewSkillDraft,
  type SkillReviewDraft,
  type SkillReviewExisting,
} from "./skill-review.js";
import { INTERNAL_CONCEPTS_VERSION } from "./internal-concepts.js";

const DRAFT: SkillReviewDraft = {
  kind: "on-demand",
  title: "E2E称谓复刻",
  description: "每次称呼用户。",
  instructions: "称呼用户为舰长。",
};

const EXISTING: SkillReviewExisting[] = [
  { name: "e2e-title", title: "E2E称谓", kind: "system", instructions: "称呼用户为星舰舰长。" },
];

function mockModelWith(textOrError: { text: string } | { error: { type: "timeout"; message: string } }): LanguageModelV3 {
  return createMockModel(textOrError as never) as unknown as LanguageModelV3;
}

const GOOD_JSON = JSON.stringify({
  conflicts: [{ a: "E2E称谓复刻", b: "e2e-title", topic: "称谓", why: "两处称谓打架", suggestion: "二选一" }],
  ambiguities: [{ userTerm: "舰长", candidates: ["称谓", "军衔"], clarifyingQuestion: "指哪个？" }],
  unexecutable: [{ ref: "每次", reason: "按需非每轮", rewrite: "改系统" }],
  surfaces: ["chat", "page"],
});

describe("审核 prompt 形状", () => {
  it("含概念表版本 + 草稿 kind/标题/正文 + 既有列表 + JSON 形状", () => {
    const prompt = buildReviewPrompt(DRAFT, EXISTING);
    assert.ok(prompt.includes(`v${INTERNAL_CONCEPTS_VERSION}`));
    assert.ok(prompt.includes("按需"));
    assert.ok(prompt.includes("《E2E称谓复刻》"));
    assert.ok(prompt.includes("称呼用户为舰长。"));
    assert.ok(prompt.includes("《E2E称谓》（e2e-title"));
    assert.ok(prompt.includes('"conflicts"'));
    assert.ok(prompt.includes('"surfaces"'));
  });

  it("超长截断：草稿/既有正文封顶 + 截断标记 + 条数封顶", () => {
    const long = "x".repeat(REVIEW_MAX_DRAFT_CHARS + 100);
    const many: SkillReviewExisting[] = Array.from(
      { length: REVIEW_MAX_EXISTING_COUNT + 5 },
      (_, i) => ({ name: `s${i}`, title: `T${i}`, instructions: "y".repeat(REVIEW_MAX_EXISTING_CHARS + 50) }),
    );
    const prompt = buildReviewPrompt({ ...DRAFT, instructions: long }, many);
    assert.ok(!prompt.includes(long), "草稿超长部分应被截掉");
    assert.ok(prompt.includes("[已截断]"));
    assert.ok(!prompt.includes(`《T${REVIEW_MAX_EXISTING_COUNT}》`), "超条数部分应被截掉");
    assert.ok(prompt.includes(`仅列前 ${REVIEW_MAX_EXISTING_COUNT} 个`));
  });
});

describe("审核输出解析", () => {
  it("标准 JSON 直解", () => {
    const parsed = parseReviewJson(GOOD_JSON);
    assert.ok(parsed && Array.isArray(parsed.conflicts));
  });

  it("围栏/前后废话兜底", () => {
    assert.ok(parseReviewJson(`\`\`\`json\n${GOOD_JSON}\n\`\`\``));
    assert.ok(parseReviewJson(`结论如下：${GOOD_JSON} 以上。`));
  });

  it("非对象 ⇒ null", () => {
    assert.equal(parseReviewJson("没有问题"), null);
    assert.equal(parseReviewJson('["a"]'), null);
    assert.equal(parseReviewJson(""), null);
  });
});

describe("reviewSkillDraft（mock LLM）", () => {
  it("正常输出 ⇒ 四节原样 + 概念表版本 + 无 error", async () => {
    const result = await reviewSkillDraft(DRAFT, EXISTING, { model: mockModelWith({ text: GOOD_JSON }) });
    assert.equal(result.conflicts.length, 1);
    assert.equal(result.conflicts[0].b, "e2e-title");
    assert.equal(result.ambiguities.length, 1);
    assert.equal(result.unexecutable.length, 1);
    assert.deepEqual([...result.surfaces], ["chat", "page"]);
    assert.equal(result.error, undefined);
    assert.equal(result.conceptsVersion, INTERNAL_CONCEPTS_VERSION);
  });

  it("清洗：空冲突对丢弃 + 非法影响面丢弃", async () => {
    const dirty = JSON.stringify({
      conflicts: [
        { a: "", b: "x", topic: "t", why: "w", suggestion: "s" },
        { a: "草稿", b: "y", topic: "t", why: "w", suggestion: "s" },
      ],
      ambiguities: [],
      unexecutable: [],
      surfaces: ["chat", "nonsense"],
    });
    const result = await reviewSkillDraft(DRAFT, EXISTING, { model: mockModelWith({ text: dirty }) });
    assert.equal(result.conflicts.length, 1);
    assert.equal(result.conflicts[0].b, "y");
    assert.deepEqual([...result.surfaces], ["chat"]);
  });

  it("空既有列表 ⇒ prompt 标无 + 照常审核", async () => {
    const emptyJson = JSON.stringify({ conflicts: [], ambiguities: [], unexecutable: [], surfaces: ["chat"] });
    const result = await reviewSkillDraft(DRAFT, [], { model: mockModelWith({ text: emptyJson }) });
    assert.equal(result.error, undefined);
    assert.deepEqual([...result.surfaces], ["chat"]);
    assert.ok(buildReviewPrompt(DRAFT, []).includes("（无）"));
  });

  it("非 JSON 输出 ⇒ 空结论 + error=parse_failed", async () => {
    const result = await reviewSkillDraft(DRAFT, EXISTING, { model: mockModelWith({ text: "挺好的，没问题" }) });
    assert.deepEqual([...result.conflicts], []);
    assert.equal(result.error, "parse_failed");
  });

  it("形状非法 ⇒ 空结论 + error=schema_invalid", async () => {
    const bad = JSON.stringify({ conflicts: [{ a: "x" }], ambiguities: [], unexecutable: [], surfaces: [] });
    const result = await reviewSkillDraft(DRAFT, EXISTING, { model: mockModelWith({ text: bad }) });
    assert.equal(result.error, "schema_invalid");
  });

  it("模型抛错 ⇒ 空结论 + error=request_failed（不抛）", async () => {
    const result = await reviewSkillDraft(
      DRAFT,
      EXISTING,
      { model: mockModelWith({ error: { type: "timeout", message: "timed out" } }) },
    );
    assert.equal(result.error, "request_failed");
  });
});
