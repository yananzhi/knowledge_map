/**
 * definition.test.ts — batch Skill 定义锁（D1 难度确认）。
 *
 * 锁的是「长程任务里批量出题前先问用户要什么难度」这条规则不许被后续改动抹掉：
 *  · 缺难度信号时必须 ask_user（带四档选项）；
 *  · 用户已有的难度信号不能被当成"没有"再多问一轮；
 *  · 选完的难度必须写进 start_batch 的 user_request（planner 靠它填 constraints.difficulty）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BATCH_SKILL } from "./definition.js";
import { DIFFICULTY_ASK_USER_OPTIONS } from "../quiz/difficulty.js";

describe("batch Skill 难度确认（D1）", () => {
  it("缺难度信号时先 ask_user，并带四档选项", () => {
    assert.match(BATCH_SKILL.instructions, /ask_user/, "应含 ask_user 规则");
    assert.match(BATCH_SKILL.instructions, /start_batch/, "应点名 start_batch");
    for (const opt of DIFFICULTY_ASK_USER_OPTIONS) {
      assert.ok(BATCH_SKILL.instructions.includes(opt), `ask_user 选项缺「${opt}」`);
    }
    assert.match(BATCH_SKILL.instructions, /不要默认按「简单」出题/, "应点名「默认简单」这个失败模式");
  });

  it("已有难度信号时不额外问一轮", () => {
    assert.match(BATCH_SKILL.instructions, /已有难度信号.*直接 start_batch/, "有信号应直接起批量");
  });

  it("混合批次完整保留用户的节点操作，并由 planner 放进同一 DAG", () => {
    for (const anchor of ["用户本轮完整原文", "create_link_node", "move", "delete", "type=main-agent", "dependsOn"]) {
      assert.ok(BATCH_SKILL.instructions.includes(anchor), `混合批次规则缺失：${anchor}`);
    }
    assert.ok(BATCH_SKILL.instructions.includes("不得把移动/引用/删除删出批次"));
  });

  it("选完的难度写进 start_batch 的 user_request（planner 靠它填 constraints.difficulty）", () => {
    assert.match(BATCH_SKILL.instructions, /写进 start_batch 的 user_request/, "应要求写进 user_request");
    assert.ok(
      BATCH_SKILL.instructions.includes("constraints.difficulty"),
      "应说明 planner 靠它填 difficulty",
    );
  });

  it("默认拆四页分册，node_id 命名合法", () => {
    for (const suffix of ["-exercise-basic", "-exercise-intermediate", "-exercise-advanced", "-exercise-challenge"]) {
      assert.ok(BATCH_SKILL.instructions.includes(suffix), `应给出四页命名 ${suffix}`);
    }
    assert.match(BATCH_SKILL.instructions, /constraints\.node_type="page:quiz"/, "四页都应是题页体裁（统一 page:quiz）");
    assert.match(BATCH_SKILL.instructions, /难度逐页递增/, "应说明逐页递增");
  });

  it("原有的取消/终态/重建规则未被挤掉（回归）", () => {
    for (const anchor of ["### 停止/取消", "### 重建", "### 终态后继续", "cancel_batch", "list_batches"]) {
      assert.ok(BATCH_SKILL.instructions.includes(anchor), `原有规则丢失：${anchor}`);
    }
  });
});
