/**
 * overlap.test.ts — 用户 Skill 判重纯函数（T1 机械判重）。
 *
 * 口径（用户 2026-09-18 批准 D6）：只判**完全相同**的 title / description（归一后），
 * 不做中文相似度启发式——中文没有可靠词面度量，误伤比漏判更贵；语义重叠交 LLM 判断（T2）。
 *
 * 关键回归：**Skill ID 不能当判重键**。`slugifySkillId` 对纯中文标题落 `skill`
 * （`skill-id.ts:33` 的 SKILL_ID_FALLBACK；2026-09-18 真机验收「分数练习 🎯」→ ID `skill`），
 * 每个中文标题都会撞 ID 并被 `uniqueSkillId` 改成 `skill-2`。拿 ID 判重会把
 * 「口算训练」和「错题复盘」判成重复。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { detectOverlaps, normalizeForCompare, type OverlapCandidate } from "./overlap.js";

function candidate(partial: Partial<OverlapCandidate> & { readonly skill_id: string }): OverlapCandidate {
  return { title: "", description: "", source: "user-file", ...partial };
}

describe("Skill 判重（overlap）", () => {
  it("同名（大小写 / 首尾与内部多空白 / 全角 归一）⇒ same_title", () => {
    const overlaps = detectOverlaps(
      { title: "  口算　训练 ", description: "出十道题" },
      [candidate({ skill_id: "kousuan", title: "口算 训练" })],
    );
    assert.equal(overlaps.length, 1);
    assert.deepEqual(overlaps[0]?.kinds, ["same_title"]);
    assert.equal(overlaps[0]?.skill_id, "kousuan");
  });

  it("同 description ⇒ same_description；两者都中 ⇒ 两个 kind", () => {
    const existing = [candidate({ skill_id: "a", title: "口算训练", description: "用户要求做口算限时训练时用。" })];
    assert.deepEqual(
      detectOverlaps({ title: "别的名字", description: "用户要求做口算限时训练时用。" }, existing)[0]?.kinds,
      ["same_description"],
    );
    assert.deepEqual(
      detectOverlaps({ title: "口算训练", description: "  用户要求做口算限时训练时用。 " }, existing)[0]?.kinds,
      ["same_title", "same_description"],
    );
  });

  it("改自己：skill_id 相同的候选被排除（改已有 Skill 不得报自己重复）", () => {
    const existing = [candidate({ skill_id: "kousuan", title: "口算训练", description: "旧描述" })];
    assert.deepEqual(detectOverlaps({ title: "口算训练", description: "新描述", skill_id: "kousuan" }, existing), []);
  });

  it("中文标题不因 Skill ID 回落 skill 而误报（判重键是 title/description，不是 ID）", () => {
    const existing = [
      candidate({ skill_id: "skill", title: "口算训练", description: "用户要求做口算限时训练时用。" }),
      candidate({ skill_id: "skill-2", title: "单词打卡", description: "用户要背单词时用。" }),
    ];
    assert.deepEqual(detectOverlaps({ title: "错题复盘", description: "考试交卷后复盘错题。" }, existing), []);
  });

  it("空 title 不参与比较（留空不得与留空互相撞名）", () => {
    const existing = [candidate({ skill_id: "x", title: "", description: "某描述" })];
    assert.deepEqual(detectOverlaps({ title: "  ", description: "另一种描述" }, existing), []);
    // 但 title 都空而 description 相同时，仍按 description 报重复
    assert.deepEqual(
      detectOverlaps({ title: "", description: "某描述" }, existing)[0]?.kinds,
      ["same_description"],
    );
  });

  it("内置（ts-builtin）候选人参与比较（内置是最强抢单者且不可覆盖）", () => {
    const existing = [
      candidate({ skill_id: "batch", title: "batch", description: "一次批量生成多个页面。", source: "ts-builtin" }),
    ];
    const overlaps = detectOverlaps({ title: "批量出题技能", description: "一次批量生成多个页面。" }, existing);
    assert.equal(overlaps.length, 1);
    assert.equal(overlaps[0]?.source, "ts-builtin");
  });

  it("normalizeForCompare：NFKC（全角→半角）+ 折叠空白 + 小写 + 去首尾", () => {
    assert.equal(normalizeForCompare("  Ａ　b\t\n c  "), "a b c");
    assert.equal(normalizeForCompare("口算训练"), "口算训练");
  });
});
