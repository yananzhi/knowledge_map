/**
 * skill-run-reminder.test.ts — F-R1-1：激活后收尾提醒只许出现在 run1。
 *
 * V4b-F1 加码的 prepareStep 收尾提醒（防 run1 对冲直建）条件漏了 run 作用域：
 * skillActivations 跨 run 共享，run2/run3 每步也被追加“本轮只收尾，不要再调任何
 * 工具”→ 执行轮系统性空转（R1：L2/L4-agent/05/learning-entry/V3b 同病根）。
 * runN 是执行轮，必须调工具；收尾提醒仅 run1。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildActivatedRunReminder } from "./agent-flow.js";
import { SKILL_ASSEMBLY } from "./skills/assembly-table.js";

describe("F-R1-1 激活收尾提醒的 run 作用域", () => {
  it("run1 + batch 激活 → 批量收尾提醒", () => {
    const r = buildActivatedRunReminder(true, [{ skill: "batch", reason: "批量建页" }]);
    assert.ok(r && r.includes("只收尾"), "run1 应收尾");
    assert.ok(r.includes("批量建页由下一阶段接管"), "批量口径");
  });

  it("run1 + learning 激活 → 学习收尾提醒", () => {
    const r = buildActivatedRunReminder(true, [{ skill: "learning", reason: "系统学习" }]);
    assert.ok(r && r.includes("只收尾"), "run1 应收尾");
    assert.ok(r.includes("系统学习规划由下一阶段接管"), "学习口径");
  });

  it("run1 无激活 → null（常态不受影响）", () => {
    assert.equal(buildActivatedRunReminder(true, []), null);
  });

  it("BUG: run2/run3 有激活也不得收尾（执行轮必须调工具）", () => {
    assert.equal(
      buildActivatedRunReminder(false, [{ skill: "learning", reason: "系统学习" }]),
      null,
      "run2-learning 不得收尾",
    );
    assert.equal(
      buildActivatedRunReminder(false, [{ skill: "batch", reason: "批量建页" }]),
      null,
      "run3-batch 不得收尾",
    );
  });
});

/**
 * 文件源（用户/项目）Skill 的收尾口径。
 *
 * 内置三分支按 Skill 名硬判，第 4 个（文件源）Skill 此前落到最后的 learning 兜底
 * ⇒ run1 对着用户说「系统学习规划由下一阶段接管」，与实际激活的 Skill 无关
 * （M9 §10-8 记录的已知 wart）。文件源 Skill 现在真能进执行轮，这条错文案会真的说给用户听。
 * 新增分支对内置三分支**字节不变**（缺省判定函数恒 false）。
 */
describe("文件源 Skill 的收尾口径", () => {
  const isRuntime = (name: string): boolean => name === "exam-recap";

  it("run1 + 仅文件源 Skill 激活 → 通用收尾口径，不得误报系统学习", () => {
    const r = buildActivatedRunReminder(true, [{ skill: "exam-recap", reason: "考试复盘" }], isRuntime);
    assert.ok(r && r.includes("只收尾"), "run1 应收尾");
    assert.ok(r.includes("执行由下一阶段接管"), `应为通用口径，实际: ${r}`);
    assert.equal(r.includes("系统学习规划"), false, "文件源 Skill 不得套用学习口径");
  });

  it("内置与文件源同轮激活 → 内置口径优先", () => {
    const mixed = buildActivatedRunReminder(
      true,
      [{ skill: "exam-recap", reason: "考试复盘" }, { skill: "learning", reason: "系统学习" }],
      isRuntime,
    );
    assert.ok(mixed?.includes("系统学习规划由下一阶段接管"), "含 learning 时走学习口径");
    const withBatch = buildActivatedRunReminder(
      true,
      [{ skill: "exam-recap", reason: "考试复盘" }, { skill: "batch", reason: "批量" }],
      isRuntime,
    );
    assert.ok(withBatch?.includes("批量建页由下一阶段接管"), "含 batch 时走批量口径");
  });

  it("缺省第三参 = 改前行为（内置路径字节不变）", () => {
    const r = buildActivatedRunReminder(true, [{ skill: "exam-recap", reason: "考试复盘" }]);
    assert.ok(r?.includes("系统学习规划由下一阶段接管"), "不传判定函数时与改前一致（兜底学习口径）");
  });
});

/**
 * M13：第 4 个可选参 `reminderFor`（表派生口径）。
 *
 * 背景：内置口径按 Skill 名硬判（batch/recap/skill-author + learning 兜底），
 * 新增 html-authoring 若不处理，run1 会对着用户说「**系统学习规划**由下一阶段接管」——
 * 与"改个页面颜色"毫无关系，是**用户可见的错误**（设计文档 D-M13-5）。
 *
 * 这里用**真装配表**（`SKILL_ASSEMBLY`）而不是假的 reminderFor，锁的是"表项真的填了"。
 */
describe("M13 表派生收尾口径（run1Reminder）", () => {
  const tableReminder = (name: string): string | undefined => SKILL_ASSEMBLY.get(name)?.run1Reminder;

  it("TC-M13-6 html-authoring 激活 → 用表项文案，不得冒用学习口径", () => {
    const r = buildActivatedRunReminder(
      true,
      [{ skill: "html-authoring", reason: "把背景改成淡蓝" }],
      () => false,
      tableReminder,
    );
    assert.ok(r, "run1 应有收尾提醒");
    assert.equal(r.includes("系统学习规划"), false, "html 域不得套用学习口径");
    assert.ok(r.includes("页面的创建/修改由下一阶段接管"), `应为 html-authoring 专属口径，实际: ${r}`);
  });

  it("表项确实填了 run1Reminder（防表被我改漏）", () => {
    assert.ok(SKILL_ASSEMBLY.get("html-authoring")?.run1Reminder, "html-authoring 表项必须有 run1Reminder");
    assert.equal(SKILL_ASSEMBLY.get("recap")?.run1Reminder, undefined, "recap 未填 ⇒ 走既有硬编码口径");
  });

  it("既有 4 条口径不受表派生影响（字节不变）", () => {
    // 真表在场时，batch/recap/skill-author 仍走各自的硬编码文案（表里没填 ⇒ 不覆盖）
    const batch = buildActivatedRunReminder(true, [{ skill: "batch", reason: "批量" }], () => false, tableReminder);
    assert.ok(batch?.includes("批量建页由下一阶段接管"), "batch 口径不变");
    const recap = buildActivatedRunReminder(true, [{ skill: "recap", reason: "总结" }], () => false, tableReminder);
    assert.ok(recap?.includes("内容总结由下一阶段接管"), "recap 口径不变");
    const author = buildActivatedRunReminder(true, [{ skill: "skill-author", reason: "建 Skill" }], () => false, tableReminder);
    assert.ok(author?.includes("Skill 的创建/修改由下一阶段接管"), "skill-author 口径不变");
    const learning = buildActivatedRunReminder(true, [{ skill: "learning", reason: "系统学" }], () => false, tableReminder);
    assert.ok(learning?.includes("系统学习规划由下一阶段接管"), "learning 兜底口径不变");
  });

  it("html-authoring 与文件源 Skill 同轮 → html 表口径优先于通用口径", () => {
    const isRuntime = (n: string): boolean => n === "exam-recap";
    const r = buildActivatedRunReminder(
      true,
      [{ skill: "exam-recap", reason: "复盘" }, { skill: "html-authoring", reason: "改页面" }],
      isRuntime,
      tableReminder,
    );
    assert.ok(r?.includes("页面的创建/修改由下一阶段接管"), `混合激活应走表口径，实际: ${r}`);
  });
});
