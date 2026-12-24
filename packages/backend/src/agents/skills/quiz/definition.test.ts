/**
 * definition.test.ts — quiz 定义锁（B3）。
 *
 * ① **逐字搬运锁**：原 BASE `### 考试/练习页面内容规范`（61 行 / 2327 字符，
 *    含原文行首缩进与重复编号的两个 "4."）必须一字不差地留在 instructions 里。
 *    用"总字符数 + 段落标题 + 关键首句"锁定（整段复制会制造新的两处存，见 html-authoring 先例）。
 * ② **槽位锁**：toolGroups 只声明单槽位 quiz（判分引擎随 makeQuizTools 走）。
 * ③ **反重叠**：instructions 不得复述 review K1 清单（methodology 的职责）
 *    与 evaluate 参数表（quiz-tools description 的职责）。
 * ④ **槽位装配锁**：`quiz` 槽位解析出 2 件，序即装配序（生产 runN 同路径）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { QUIZ_SKILL, QUIZ_SKILL_NAME } from "./definition.js";
import { QUIZ_TOOL_NAMES } from "./tool-names.js";
import { DIFFICULTY_ASK_USER_OPTIONS } from "./difficulty.js";
import { REVIEW_K1_ANCHORS } from "../review/methodology.js";

/** 搬来的段落标题（B3 只搬 1 段）。 */
const MIGRATED_HEADINGS = [
  "### 考试/练习页面（page:quiz）内容规范",
] as const;

/**
 * Skill instructions 总字符数锁。
 *
 * 基线：
 *   · 3059 —— B3 逐字搬运完成时（2327 字符规范段 + 选路/协作段）。
 *   · 4688 —— D1 升级「6. 题型与难度」为四档阶梯（+ 易错题/跨领域应用题硬规则）
 *            并加「出题前先确认难度」段。
 *   · 6207 —— 答案解析单源接入：data-concepts 必填 + 隐藏解析块结构 +
 *            逐个选项说明对错/考察知识点/非选择题思路要求。
 *   · 6292 —— V2：选项解析按原顺序、只写内容与原因（禁止重复写对错前缀）。
 *   · 6276 —— V19：题页统一为 page:quiz，规范标题移除 / page:exercise。
 * 改动 Skill 内容时同步更新本常量。
 */
const INSTRUCTIONS_CHARS = 6276;

describe("B3 quiz 定义", () => {
  it("manifest 合法：kebab-case 名 / 非空 description / version 1", () => {
    assert.equal(QUIZ_SKILL.manifest.name, QUIZ_SKILL_NAME);
    assert.equal(QUIZ_SKILL_NAME, "quiz");
    assert.match(QUIZ_SKILL.manifest.name, /^[a-z]+(-[a-z]+)*$/);
    assert.ok(QUIZ_SKILL.manifest.description.trim().length > 0);
    assert.equal(QUIZ_SKILL.manifest.version, 1);
  });

  it("toolGroups 只声明单槽位 quiz", () => {
    assert.deepEqual(QUIZ_SKILL.toolGroups, ["quiz"]);
  });

  it("逐字搬运锁：规范段齐全 + instructions 总字符数不变", () => {
    for (const h of MIGRATED_HEADINGS) {
      assert.ok(QUIZ_SKILL.instructions.includes(h), `搬来的段落「${h}」不见了`);
    }
    // 规范关键行（行首缩进与重复编号是"逐字"的指纹）
    for (const line of [
      "   ```html",
      "4. **题目解析标注**",
      "4. **表单控件**",
      '<button class="clear-btn" onclick="clearQuizState()">清除答题记录</button>',
    ]) {
      assert.ok(QUIZ_SKILL.instructions.includes(line), `规范关键行丢失：${line.slice(0, 40)}`);
    }
    const actual = [...QUIZ_SKILL.instructions].length;
    assert.equal(
      actual,
      INSTRUCTIONS_CHARS,
      `instructions 字符数变了（${actual} vs 锁定的 ${INSTRUCTIONS_CHARS}）：有意改动请同步更新本常量`,
    );
  });

  it("反重叠：不含 review K1 清单措辞", () => {
    for (const anchor of REVIEW_K1_ANCHORS) {
      assert.ok(
        !QUIZ_SKILL.instructions.includes(anchor),
        `instructions 不得出现 K1 锚点「${anchor}」——那是 methodology 的职责`,
      );
    }
    // K2（本 Skill 自有）：判分协作必须在
    assert.ok(QUIZ_SKILL.instructions.includes("evaluate_quiz_answers"), "应含判分协作说明");
    assert.ok(QUIZ_SKILL.instructions.includes("extract_quiz_questions"), "应含题目结构协作说明");
  });

  // ===========================================================================
  // D1：难度阶梯 + 缺难度信号先 ask_user（「默认出题偏简单」的修复处）
  // ===========================================================================

  it("D1: 题型与难度段是四档阶梯，且要求逐级递增分册", () => {
    for (const label of ["基础", "中等", "难", "挑战"]) {
      assert.ok(QUIZ_SKILL.instructions.includes(label), `难度阶梯缺「${label}」档`);
    }
    assert.match(QUIZ_SKILL.instructions, /四页/, "应说明默认四页分册");
    assert.match(QUIZ_SKILL.instructions, /易错题/, "应要求易错题");
    assert.match(QUIZ_SKILL.instructions, /跨领域应用题/, "应要求跨领域应用题");
    // 旧口径（无难度维度的题量口径）不得残留
    assert.ok(!QUIZ_SKILL.instructions.includes("初始测验：5-8 题"), "旧的「5-8 题」口径应被四档阶梯取代");
    assert.ok(!QUIZ_SKILL.instructions.includes("练习：3-5 题"), "旧的「3-5 题」口径应被四档阶梯取代");
  });

  it("D1: 缺难度信号时先 ask_user（带四档选项），并说明已答则直出", () => {
    assert.ok(QUIZ_SKILL.instructions.includes("ask_user"), "应含 ask_user 难度确认规则");
    for (const opt of DIFFICULTY_ASK_USER_OPTIONS) {
      assert.ok(QUIZ_SKILL.instructions.includes(opt), `ask_user 选项缺「${opt}」`);
    }
    assert.match(QUIZ_SKILL.instructions, /不要默认按"简单"出题/, "应点名「默认简单」这个失败模式");
    assert.match(QUIZ_SKILL.instructions, /已有难度信号.*直接出/, "有难度信号时不该多问一轮");
  });

  it("D1: 四页分册给出合法 node_id 命名（数字段首非法，勿用 -2 风格）", () => {
    assert.ok(
      QUIZ_SKILL.instructions.includes("{概念slug}-exercise-basic"),
      "应给出四页分册 node_id 命名",
    );
    assert.match(QUIZ_SKILL.instructions, /勿用 -2 风格/, "应警示 node-id 约束");
  });

  it("槽位装配锁：quiz 槽位解析出 2 件（序即装配序，生产 runN 同 loader）", async () => {
    const { loadSkillToolGroups } = await import("../tool-slots.js");
    const keys = Object.keys(
      loadSkillToolGroups(["quiz"], {
        toolCtx: { userId: "u", dataDir: "d" } as never,
        batchJobDeps: undefined,
      }),
    );
    assert.deepEqual(keys, [...QUIZ_TOOL_NAMES]);
  });

  it("runN 形状锁：quiz 执行轮 = BASE + 槽位 2 件（生产同路径）", async () => {
    const { createAgentTools } = await import("../../tools/index.js");
    const tools = createAgentTools(
      "u",
      "data-test-quiz-slot-nonexistent",
      undefined, // introGenerationMode
      undefined, // llmConfig
      undefined, // introModelOverride
      undefined, // quizEvalModelOverride
      undefined, // rawLog
      undefined, // abortSignal
      undefined, // reviewModelOverride
      undefined, // reviewAnimationMode
      undefined, // learningModelOverride
      undefined, // selectedNodeId
      {
        batchJobDeps: { userId: "u", dataDir: "d", llmConfig: {} },
        toolGroups: ["quiz"],
        withActivateSkillTool: false,
      },
    );
    const keys = Object.keys(tools);
    // 槽位工具按声明序追加在 BASE 之后（装配序 = toolGroups 声明序）
    assert.deepEqual(keys.slice(-2), [...QUIZ_TOOL_NAMES]);
    for (const name of QUIZ_TOOL_NAMES) {
      assert.ok(tools[name], `${name} 经 quiz 槽位注册`);
    }
  });
});
