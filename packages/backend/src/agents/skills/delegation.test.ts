/**
 * delegation.test.ts — Skill 委托查表单测（C-大 TDD 先行）。
 *
 * 原 agent-flow 三元（learning > batch）语义必须字节等价，recap 垫底。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SKILL_DELEGATION_PRIORITY,
  KNOWN_SKILL_NAMES,
  nextPendingSkill,
  nextPendingSkillBatch,
} from "./delegation.js";

describe("Skill delegation table (C-大)", () => {
  it("优先级 learning > batch > recap > skill-author > html-authoring > quiz（原三元语义 + 后续内置垫底）", () => {
    assert.deepEqual(
      [...SKILL_DELEGATION_PRIORITY],
      ["learning", "batch", "recap", "skill-author", "html-authoring", "quiz", "physics-station-teaching"],
    );
  });

  it("双激活取高优先级（learning+batch → learning；batch+recap → batch）", () => {
    assert.equal(nextPendingSkill(["batch", "learning"], new Set()), "learning");
    assert.equal(nextPendingSkill(["recap", "batch"], new Set()), "batch");
    assert.equal(nextPendingSkill(["recap", "learning", "batch"], new Set()), "learning");
  });

  it("去重 + 已载入排除（链严格增长，不断链不回头）", () => {
    assert.equal(nextPendingSkill(["batch", "batch"], new Set()), "batch");
    assert.equal(
      nextPendingSkill(["learning", "batch"], new Set(["learning"])),
      "batch",
    );
    assert.equal(
      nextPendingSkill(["learning", "batch", "recap"], new Set(["learning", "batch"])),
      "recap",
    );
  });

  it("无待委托 → undefined（不委托）；全载入 → undefined", () => {
    assert.equal(nextPendingSkill([], new Set()), undefined);
    assert.equal(
      nextPendingSkill(["batch"], new Set(["batch"])),
      undefined,
    );
  });

  it("未知名永不委托（activate_skill 工具层已拦，此处兜底）", () => {
    assert.equal(nextPendingSkill(["research"], new Set()), undefined);
  });

  it("KNOWN_SKILL_NAMES 与优先级表同源（run 判定 double-gate 用）", () => {
    assert.deepEqual(
      [...KNOWN_SKILL_NAMES].sort(),
      ["batch", "html-authoring", "learning", "physics-station-teaching", "quiz", "recap", "skill-author"],
    );
  });
});

describe("A方案：nextPendingSkillBatch 同批委托", () => {
  const ORDER = ["learning", "batch", "html-authoring", "file-a", "file-b"];
  const zeroOf = (zero: readonly string[]) => (name: string) => zero.includes(name);

  it("缺席 isZeroTool ⇒ 退化旧单委托（零行为变化）", () => {
    assert.deepEqual(nextPendingSkillBatch(["batch", "learning"], new Set()), ["learning"]);
    assert.deepEqual(nextPendingSkillBatch([], new Set()), []);
    assert.deepEqual(nextPendingSkillBatch(["research"], new Set()), []);
  });

  it("首个有槽位者 + 全部零工具者同批（声波事故形状）", () => {
    assert.deepEqual(
      nextPendingSkillBatch(
        ["html-authoring", "file-a", "file-b"],
        new Set(),
        ORDER,
        zeroOf(["file-a", "file-b"]),
      ),
      ["html-authoring", "file-a", "file-b"],
    );
  });

  it("全零工具一批全带走", () => {
    assert.deepEqual(
      nextPendingSkillBatch(["file-b", "file-a"], new Set(), ORDER, zeroOf(["file-a", "file-b"])),
      ["file-a", "file-b"],
    );
  });

  it("两个有槽位者：优先级首个为批首 + 全部零工具者同批", () => {
    assert.deepEqual(
      nextPendingSkillBatch(
        ["html-authoring", "batch", "file-a"],
        new Set(),
        ORDER,
        zeroOf(["file-a"]),
      ),
      ["batch", "file-a"],
    );
  });

  it("已载入排除 + 链严格增长（载入后不再委托）", () => {
    const isZero = zeroOf(["file-a", "file-b"]);
    assert.deepEqual(
      nextPendingSkillBatch(["html-authoring", "file-a", "file-b"], new Set(["html-authoring", "file-a", "file-b"]), ORDER, isZero),
      [],
    );
    assert.deepEqual(
      nextPendingSkillBatch(["html-authoring", "file-a"], new Set(["html-authoring"]), ORDER, isZero),
      ["file-a"],
    );
  });

  it("后台型在场 ⇒ 恒单委托（防对冲：后台轮先走，约定轮随后）", () => {
    const isZero = zeroOf(["file-a"]);
    const isBg = (name: string) => name === "batch";
    // batch + 文件约定同激活：本批只取优先级首个（batch），文件约定留待下一批
    assert.deepEqual(
      nextPendingSkillBatch(["batch", "file-a"], new Set(), ["batch", "file-a"], isZero, isBg),
      ["batch"],
    );
    // 无后台型时同批（对照）
    assert.deepEqual(
      nextPendingSkillBatch(["batch", "file-a"], new Set(), ["batch", "file-a"], isZero),
      ["batch", "file-a"],
    );
    // 全零工具但含"后台型零工具"（假想）⇒ 同样单委托
    assert.deepEqual(
      nextPendingSkillBatch(["file-a", "file-b"], new Set(), ORDER, isZero, () => true),
      ["file-a"],
    );
  });
});
