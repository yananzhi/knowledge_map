/**
 * learning/definition.test.ts — C0 学习 Skill 定义（不接线）。
 *
 * 逐字稿来源：plan/tmp/2026-09-10-guided-skill-design.md 附录 A（已批准）。
 * 只断言定义内容 + 双 Skill 注册；不碰 agent-flow / createAgentTools（C1 才接线）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createSkillRegistry } from "../loader.js";
import { BATCH_SKILL } from "../batch/definition.js";
import { LEARNING_SKILL, LEARNING_SKILL_NAME } from "./definition.js";

describe("C0 learning 定义内容（附录 A 逐字稿）", () => {
  it("manifest 名称/版本正确", () => {
    assert.equal(LEARNING_SKILL.manifest.name, "learning");
    assert.equal(LEARNING_SKILL_NAME, "learning");
    assert.equal(LEARNING_SKILL.manifest.version, 1);
  });

  it("manifest 含触发句 + 续学句 + 负样本尾巴 + 规模门槛句 + 口语不激活句", () => {
    const d = LEARNING_SKILL.manifest.description;
    assert.ok(d.includes("系统学"), "触发句");
    assert.ok(d.includes("续学"), "续学句");
    assert.ok(d.includes("确认学习计划要建页"), "确认建页 followup 触发（F-R1-9：防 batch 抢确认单）");
    assert.ok(d.includes("停动画"), "负样本尾巴");
    assert.ok(d.includes("一两页能讲清"), "规模门槛句");
    assert.ok(d.includes("一句话口语不激活"), "口语不激活句（Loop2 Class A：我想学X默认单页）");
  });

  it("instructions 含六节：何时用/负样本/规模门槛/标准流程/续学对接/缺口约束/批量协作", () => {
    const ins = LEARNING_SKILL.instructions;
    for (const section of [
      "### 何时用",
      "### 不要用",
      "### 规模门槛",
      "### 标准流程",
      "### 续学对接",
      "### 缺口与范围约束",
      "### 批量建页（免确认单快车道，与冻结确认单分工）",
    ]) {
      assert.ok(ins.includes(section), `缺失 ${section}`);
    }
  });

  it("规模门槛：两路触发 + 小目标举例 + 模糊不建", () => {
    const ins = LEARNING_SKILL.instructions;
    assert.ok(ins.includes("用户显式要求"), "显式触发");
    assert.ok(ins.includes("自动探测"), "自动探测");
    assert.ok(ins.includes("线段"), "小目标举例");
    assert.ok(ins.includes("边界模糊时不建计划"), "模糊兜底");
  });

  it("续学对接：先 list 再 get + 不重复建", () => {
    const ins = LEARNING_SKILL.instructions;
    assert.ok(ins.includes("list_learning_plans"));
    assert.ok(ins.includes("get_learning_plan"));
  });

  it("F-L2-2 进度追问当续学信号（无“学”字也先查）", () => {
    const ins = LEARNING_SKILL.instructions;
    const d = LEARNING_SKILL.manifest.description;
    assert.ok(ins.includes("上次学到哪"), "instructions 进度追问触发");
    assert.ok(ins.includes("即使句子里没有“学”字"), "instructions 显式说明无学字也触发");
    assert.ok(d.includes("上次学到哪"), "manifest 进度追问触发（run1 选路）");
  });

  it("B6 修A：纯进度追问查无计划回落（不建计划不建页，禁对冲页）", () => {
    const ins = LEARNING_SKILL.instructions;
    assert.ok(ins.includes("纯进度追问"), "回落条款标题");
    assert.ok(ins.includes("查无进行中计划"), "查无分支");
    assert.ok(ins.includes("不建计划、不建页"), "回落动作");
    assert.ok(ins.includes("对冲"), "禁对冲页（cont-where 实证行为）");
    assert.ok(ins.includes("纯进度追问查无计划则按续学对接节回落"), "执行轮首步指向回落（非新目标流程）");
  });

  it("I-1 批量建页双入口分工（快车道 vs 冻结确认单）", () => {
    const ins = LEARNING_SKILL.instructions;
    assert.ok(ins.includes("免确认单快车道"), "I-1 牌子更新");
    assert.ok(ins.includes("是否需二次确认"), "I-1 分工依据写清");
    assert.ok(ins.includes("freeze_plan_for_build"), "I-1 指向确认单链路");
  });

  it("执行轮防转交（F-L2-1：run2 空转话术回归）", () => {
    const ins = LEARNING_SKILL.instructions;
    assert.ok(ins.includes("不要再转交"), "执行轮自指");
    assert.ok(ins.includes("首步必调 list_learning_plans"), "无条件首步（新学续学皆先 list）");
    assert.ok(ins.includes("禁止零工具收尾"), "零工具红线");
  });

  it("首句预确认直冻（F-R1-7：系统学X+页面都建好一次说完）", () => {
    const ins = LEARNING_SKILL.instructions;
    assert.ok(ins.includes("用户首句一次说完"), "预确认触发");
    assert.ok(ins.includes("直接调 freeze_plan_for_build"), "直冻动作");
  });

  it("已授权同 turn 连调（F-R1-9：全部建好吧免二次确认）", () => {
    const ins = LEARNING_SKILL.instructions;
    assert.ok(ins.includes("同 turn 连调 freeze→confirm"), "连调动作");
  });

  it("学科级例外（F-R1-8A）：学科整体恒激活，不受口语条款限制", () => {
    const d = LEARNING_SKILL.manifest.description;
    assert.ok(d.includes("学科级例外"), "例外标记");
    assert.ok(d.includes("decompose→ask"), "学科走细化入口");
    assert.ok(d.includes("不受上一句口语条款限制"), "口语条款让位");
  });

  it("8 工具名齐备（decompose/probe/assess/create/update/advance/get/list）", () => {
    const ins = LEARNING_SKILL.instructions;
    for (const tool of [
      "decompose_learning_goal",
      "probe_concept_mastery",
      "assess_probe_answers",
      "create_learning_plan",
      "update_learning_plan",
      "advance_learning_plan",
      "get_learning_plan",
      "list_learning_plans",
    ]) {
      assert.ok(ins.includes(tool), `缺失 ${tool}`);
    }
  });
});

describe("C0 双 Skill 注册（registry 含 batch + learning）", () => {
  it("buildManifestSection 含双行", () => {
    const registry = createSkillRegistry();
    registry.register(BATCH_SKILL);
    registry.register(LEARNING_SKILL);
    const section = registry.buildManifestSection();
    assert.ok(section.includes("- batch:"), "含 batch 行");
    assert.ok(section.includes("- learning:"), "含 learning 行");
  });
});
