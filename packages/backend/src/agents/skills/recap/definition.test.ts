/**
 * recap/definition.test.ts — 第三 Skill 定义单测（C，TDD 先行）。
 *
 * 覆盖：manifest 非空 + 触发词锚点（总结/回顾/汇总）+ 与 batch/learning
 * 触发词零交集声明 + instructions 含只读/禁写/禁转交锚点。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RECAP_SKILL, RECAP_SKILL_NAME } from "./definition.js";

describe("Recap definition (C)", () => {
  it("manifest 非空 + instructions 含 4 锚点", () => {
    assert.equal(RECAP_SKILL.manifest.name, RECAP_SKILL_NAME);
    assert.ok(RECAP_SKILL.manifest.description.trim().length > 0);
    for (const anchor of ["总结", "search_nodes", "get_node", "禁"]) {
      const hit =
        RECAP_SKILL.manifest.description.includes(anchor) ||
        RECAP_SKILL.instructions.includes(anchor);
      assert.ok(hit, `定义缺锚点: ${anchor}`);
    }
  });

  it("触发词与 batch/learning 零交集（防选路 flicker）", () => {
    const desc = RECAP_SKILL.manifest.description;
    // 先剥指路句式（边界清晰才不抢单），再查裸触发词：
    // 系统学/规划学习/继续学/批量/全量建页。
    const stripped = desc
      .replace("批量建页走 batch Skill", "")
      .replace("系统学习走 learning Skill", "");
    for (const other of ["系统学", "规划学习", "继续学", "批量", "全量建页"]) {
      assert.ok(!stripped.includes(other), `recap 描述不得含裸触发词 ${other}（选路交集）`);
    }
    // 指路句式必须存在
    assert.ok(desc.includes("batch Skill"), "应指路 batch");
    assert.ok(desc.includes("learning Skill"), "应指路 learning");
  });

  it("instructions 禁写 + 禁转交（run2 纯只读，终 run）", () => {
    assert.ok(RECAP_SKILL.instructions.includes("禁任何写工具"), "应禁写");
    assert.ok(RECAP_SKILL.instructions.includes("禁转交其他 Skill"), "应禁转交");
  });
});
