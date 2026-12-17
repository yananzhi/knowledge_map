/**
 * assembly-table.test.ts — M9 T1 装配表结构测试（TC-M9-1/2/3）。
 *
 * 纯数据断言（不执行 loader、不碰生产路径）：表结构、别名等价、优先级序。
 * loader 执行等价由 skill-assembly-order.test.ts 的 S2/S3 锁死。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SKILL_ASSEMBLY,
  createSkillAssemblyTable,
  BUILTIN_SKILL_ENTRIES,
  FILE_SKILL_DELEGATION_RANK,
} from "./assembly-table.js";
import { nextPendingSkill } from "./delegation.js";
import type { SkillDefinition } from "./types.js";

/** 文件源 Skill 的等价定义（instructions 正文只有执行轮才注入，这里只关心表项语义）。 */
function fileSkill(name: string, description = `${name} 的说明。`): SkillDefinition {
  return {
    manifest: { name, description, version: 1 },
    instructions: `## ${name}\n正文`,
    source: "user-file",
  };
}

describe("M9 装配表（TC-M9-1 结构自检）", () => {
  it("names = 注册序 batch,learning,recap,skill-author,html-authoring,quiz；delegationOrder 按档位 learning,batch,recap,skill-author,html-authoring,quiz", () => {
    assert.deepEqual(SKILL_ASSEMBLY.names(), ["batch", "learning", "recap", "skill-author", "html-authoring", "quiz", "physics-station-teaching"]);
    assert.deepEqual(SKILL_ASSEMBLY.delegationOrder(), ["learning", "batch", "recap", "skill-author", "html-authoring", "quiz", "physics-station-teaching"]);
  });

  it("knownNames 六元；recap 单槽位 content-search（2026-09-23 起不再是零工具）", () => {
    assert.deepEqual([...SKILL_ASSEMBLY.knownNames()].sort(), ["batch", "html-authoring", "learning", "physics-station-teaching", "quiz", "recap", "skill-author"]);
    // M11-D1：toolLoaders 由 definition.toolGroups 派生 ⇒ 恒为数组；recap 声明 ["content-search"]
    assert.deepEqual(SKILL_ASSEMBLY.get("recap")?.toolLoaders?.map((l) => l.slot), ["content-search"]);
    assert.deepEqual(SKILL_ASSEMBLY.get("recap")?.definition.toolGroups, ["content-search"]);
    assert.equal(SKILL_ASSEMBLY.get("recap")?.chainContinues, undefined);
  });

  it("skill-author：单槽位 skill-authoring、写白名单 3 件、不续链", () => {
    const entry = SKILL_ASSEMBLY.get("skill-author");
    assert.deepEqual(entry?.definition.toolGroups, ["skill-authoring"]);
    assert.deepEqual(entry?.toolLoaders?.map((l) => l.slot), ["skill-authoring"]);
    assert.deepEqual(entry?.writableToolNames, ["list_skills", "read_user_skill", "save_user_skill"]);
    assert.equal(entry?.chainContinues, undefined, "一次创建不需续链（链天然终止）");
    assert.equal(entry?.delegationRank, 4, "排在三个内置之后、文件源（100）之前");
  });

  it("loadSkillsFor：batch→[batch]，recap→[recap]（2026-09-23 起载 content-search），skill-author→[skill-author]，quiz→[quiz]，undefined/未知→[]", () => {
    assert.deepEqual(SKILL_ASSEMBLY.loadSkillsFor("batch"), ["batch"]);
    assert.deepEqual(SKILL_ASSEMBLY.loadSkillsFor("learning"), ["learning"]);
    assert.deepEqual(SKILL_ASSEMBLY.loadSkillsFor("recap"), ["recap"]);
    assert.deepEqual(SKILL_ASSEMBLY.loadSkillsFor("skill-author"), ["skill-author"]);
    assert.deepEqual(SKILL_ASSEMBLY.loadSkillsFor("quiz"), ["quiz"]);
    assert.deepEqual(SKILL_ASSEMBLY.loadSkillsFor(undefined), []);
    assert.deepEqual(SKILL_ASSEMBLY.loadSkillsFor("no-such-skill"), []);
  });

  it("run1ProtocolAppendFor：learning 在册才拼收尾句", () => {
    const append = SKILL_ASSEMBLY.run1ProtocolAppendFor(new Set(["batch", "learning", "recap"]));
    assert.ok(append.includes("activate_skill(learning)"), `应含收尾句，实际: ${append.slice(0, 40)}`);
    assert.equal(SKILL_ASSEMBLY.run1ProtocolAppendFor(new Set(["batch"])), "");
    assert.equal(SKILL_ASSEMBLY.run1ProtocolAppendFor(new Set()), "");
  });

  it("chainContinues 仅 learning；writableToolNames 各行齐备", () => {
    assert.equal(SKILL_ASSEMBLY.get("learning")?.chainContinues, true);
    assert.equal(SKILL_ASSEMBLY.get("batch")?.chainContinues, undefined);
    assert.deepEqual(SKILL_ASSEMBLY.get("batch")?.writableToolNames,
      ["start_batch", "query_batch", "cancel_batch", "list_batches", "resume_batch_handoff"]);
    assert.ok((SKILL_ASSEMBLY.get("learning")?.writableToolNames?.length ?? 0) === 11);
    assert.ok((SKILL_ASSEMBLY.get("skill-author")?.writableToolNames?.length ?? 0) === 3);
  });
});

describe("M9 装配表（TC-M9-2 别名等价）", () => {
  it("loadLearningTools 别名只选 learning-tools 一件（S2=34 的形状来源）", () => {
    const loaders = SKILL_ASSEMBLY.resolveLoaders({ loadLearningTools: true });
    assert.deepEqual(loaders.map((l) => l.id), ["learning-tools"]);
  });

  it("双别名 = 两件且次序 learning→bridge（与 loadSkills:[learning] 同序）", () => {
    const viaAlias = SKILL_ASSEMBLY.resolveLoaders({ loadLearningTools: true, loadBridgeTools: true });
    const viaName = SKILL_ASSEMBLY.resolveLoaders({ loadSkills: ["learning"] });
    assert.deepEqual(viaAlias.map((l) => l.id), ["learning-tools", "bridge-tools"]);
    assert.deepEqual(viaName.map((l) => l.id), ["learning-tools", "bridge-tools"]);
  });

  it("loadBridgeTools 单独 = bridge 一件", () => {
    assert.deepEqual(
      SKILL_ASSEMBLY.resolveLoaders({ loadBridgeTools: true }).map((l) => l.id),
      ["bridge-tools"],
    );
  });

  it("别名 + loadSkills 混给按 id 去重（保首次序）", () => {
    const loaders = SKILL_ASSEMBLY.resolveLoaders({
      loadSkills: ["learning"], loadLearningTools: true, loadBridgeTools: true,
    });
    assert.deepEqual(loaders.map((l) => l.id), ["learning-tools", "bridge-tools"]);
  });

  it("未知 Skill 名抛错（拒绝静默半截）", () => {
    assert.throws(
      () => SKILL_ASSEMBLY.resolveLoaders({ loadSkills: ["nope"] }),
      /未知 Skill/,
    );
  });

  it("空输入 = 空 loader 集（run1 形状来源）", () => {
    assert.deepEqual(SKILL_ASSEMBLY.resolveLoaders({}), []);
  });
});

describe("M9 装配表（TC-M9-3 优先序不变）", () => {
  it("nextPendingSkill 全集待定 → learning（与既有 delegation 同构）", () => {
    assert.equal(nextPendingSkill(["recap", "learning", "batch"], []), "learning");
  });

  it("表 delegationOrder 与 delegation 行为一致", () => {
    const order = SKILL_ASSEMBLY.delegationOrder();
    // batch 待定、learning 已载入 → batch
    assert.equal(nextPendingSkill(["learning", "batch"], new Set(["learning"])), "batch");
    assert.equal(order[0], "learning");
    assert.equal(order[order.length - 1], "physics-station-teaching");
  });

  it("createSkillAssemblyTable 空表可用（get/knownNames 空语义）", () => {
    const empty = createSkillAssemblyTable([]);
    assert.deepEqual(empty.names(), []);
    assert.deepEqual(empty.delegationOrder(), []);
    assert.deepEqual(empty.loadSkillsFor("batch"), []);
    assert.equal(BUILTIN_SKILL_ENTRIES.length, 7);
  });
});

/**
 * 运行时（文件源）Skill 并入。
 *
 * 背景：文件源 Skill 只注册进 registry 时，能进 manifest 清单、`activate_skill` 也能查到，
 * 但委托链与 run 判定都读装配表 ⇒ 激活后不起执行轮、instructions 永不注入（用户 Skill 半生效）。
 * 端到端行为见 `src/agents/user-skill-execution.test.ts`；此处锁表项语义与零漂移快路径。
 */
describe("装配表：运行时（文件源）Skill 并入", () => {
  it("无新增时返回同一对象（常态路径零开销 = 装配字节零漂移）", () => {
    assert.equal(SKILL_ASSEMBLY.withRuntimeSkills([]), SKILL_ASSEMBLY);
    assert.equal(
      SKILL_ASSEMBLY.withRuntimeSkills([fileSkill("recap")]),
      SKILL_ASSEMBLY,
      "已在表中的名字（含内置）不产生新表",
    );
  });

  it("文件 Skill 追加在全部内置之后（内置优先），且进 knownNames", () => {
    const table = SKILL_ASSEMBLY.withRuntimeSkills([fileSkill("exam-recap")]);
    assert.deepEqual(table.names(), ["batch", "learning", "recap", "skill-author", "html-authoring", "quiz", "physics-station-teaching", "exam-recap"]);
    assert.deepEqual(table.delegationOrder(), ["learning", "batch", "recap", "skill-author", "html-authoring", "quiz", "physics-station-teaching", "exam-recap"]);
    assert.ok(table.knownNames().has("exam-recap"));
    assert.equal(table.get("exam-recap")?.delegationRank, FILE_SKILL_DELEGATION_RANK);
  });

  it("文件 Skill 表项：零工具 + 续链 + worker 轮（与 recap 解绑）", () => {
    // 曾与 recap 同形（不续链 + batch 回退）；线上 s_20261010_133918_780_0005 证明：
    // 约定型 Skill 会被它死锁（整轮禁写 + 无升级通道），现改为 worker 语义。
    const entry = SKILL_ASSEMBLY.withRuntimeSkills([fileSkill("exam-recap")]).get("exam-recap");
    assert.deepEqual(entry?.toolLoaders, []);
    assert.equal(entry?.definition.toolGroups, undefined);
    assert.equal(entry?.chainContinues, true);
    assert.equal(entry?.workerRun, true);
    // writableToolNames 仍缺席：回退分支保留（后台型在场时用），workerRun 判定走在它前面
    assert.equal(entry?.writableToolNames, undefined);
    assert.deepEqual(SKILL_ASSEMBLY.withRuntimeSkills([fileSkill("exam-recap")]).loadSkillsFor("exam-recap"), []);
  });

  it("委托链认得出文件 Skill（BUG 根因：此前只看内置名）", () => {
    const table = SKILL_ASSEMBLY.withRuntimeSkills([fileSkill("exam-recap")]);
    assert.equal(nextPendingSkill(["exam-recap"], new Set(), table.delegationOrder()), "exam-recap");
    assert.equal(
      nextPendingSkill(["exam-recap"], new Set(["exam-recap"]), table.delegationOrder()),
      undefined,
      "已载入 ⇒ 不再委托（链终止）",
    );
    assert.equal(
      nextPendingSkill(["exam-recap", "learning"], new Set(), table.delegationOrder()),
      "learning",
      "同轮激活多个 ⇒ 内置优先",
    );
  });

  it("文件永不覆盖内置：同名定义被忽略，内置表项原样保留", () => {
    const table = SKILL_ASSEMBLY.withRuntimeSkills([fileSkill("batch", "我的假 batch")]);
    assert.equal(table, SKILL_ASSEMBLY, "唯一候选是内置名 ⇒ 无新增、原表返回");
    assert.equal(table.get("batch")?.definition.manifest.description.startsWith("我的假 batch"), false);
  });

  it("追加新文件 Skill 不改变已并入表的结构（可链式并入）", () => {
    const once = SKILL_ASSEMBLY.withRuntimeSkills([fileSkill("skill-a")]);
    const twice = once.withRuntimeSkills([fileSkill("skill-a"), fileSkill("skill-b")]);
    assert.deepEqual(twice.names(), ["batch", "learning", "recap", "skill-author", "html-authoring", "quiz", "physics-station-teaching", "skill-a", "skill-b"]);
    assert.equal(twice.get("skill-a")?.definition.manifest.name, "skill-a");
    assert.ok(twice.knownNames().has("skill-b"));
  });
});
