/**
 * learning-planner 真实 LLM 实验（docs/profile/08-实验原型.md §2.3 + 09 §4 goal_scope）
 *
 * 6 个用例：勾股定理 / 分数加法 / 光合作用（骨架 suitable）
 *   + 数学-范围判定（too_broad）/ 分数-四年级（suitable）/ 分数-高中（any，观察用例）。
 * 录制/回放：
 *   - force-real-and-record：真调 LLM，把原始文本写入 fixtures/ 目录
 *   - force-real：真调 LLM，不写 fixture
 *   - mixed-cache-test：有 fixture 用 mock 回放（0 token），无则 skip（CI 0 token）
 *   - only-cached：有 fixture 回放，无则 skip
 *
 * 运行：
 *   npm run test:real:record   # 真调 + 录制
 *   npm run test:real          # 混合缓存（CI 0 token）
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import {
  LearningConceptEntrySchema,
  PlanPrerequisiteSchema,
  PlanApplicationSchema,
} from "@knowledge-world/shared";
import { decomposeLearningGoal } from "../agents/learning-planner.js";
import { createMockModel } from "../agents/mock-llm.js";
import { createRecordingModel } from "../test-cases/_runner/recording-model.js";
import { loadTestConfig } from "../test-cases/_runner/test-config.js";
import { getDirname } from "../test-cases/_runner/path-helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";

const __dirname = getDirname(import.meta.url);
const FIXTURE_DIR = path.join(__dirname, "fixtures", "learning-plan");

interface Fixture {
  case_id: string;
  recorded_at: string;
  model: string;
  raw_text: string;
}

interface CaseSpec {
  caseId: string;
  goal: string;
  /** 前置概念至少一个命中这些子串之一 */
  prerequisiteHints: string[];
  /** 向外连接：至少一条 extension 的 outside 命中这些子串之一（仅新 case 断言，老录制无该字段不受影响） */
  extensionHints?: string[];
  /** 学生年级（goal_scope 判定参考，09 §4.1） */
  studentLevel?: string;
  /** 期望范围判定：suitable（默认，跑骨架断言）/ too_broad（跑建议断言）/ any（两者自洽即可） */
  expectedScope?: "suitable" | "too_broad" | "any";
}

const CASES: CaseSpec[] = [
  { caseId: "learning-plan-勾股定理", goal: "学习勾股定理", prerequisiteHints: ["直角", "角度", "三角形", "平方"] },
  { caseId: "learning-plan-分数加法", goal: "学习分数加法", prerequisiteHints: ["分数", "通分", "约分", "分母", "分子"] },
  { caseId: "learning-plan-光合作用", goal: "学习光合作用", prerequisiteHints: ["叶", "光", "能量", "植物", "二氧化碳", "氧气"] },
  // goal_scope 扩展用例（增量 2，09 §4）
  { caseId: "learning-plan-数学-范围判定", goal: "学数学", prerequisiteHints: [], studentLevel: "四年级", expectedScope: "too_broad" },
  { caseId: "learning-plan-分数-四年级", goal: "学分数", prerequisiteHints: ["分数", "分母", "分子", "平均分", "除法"], studentLevel: "四年级", expectedScope: "suitable" },
  { caseId: "learning-plan-分数-高中", goal: "学分数", prerequisiteHints: ["分数", "分母", "分子", "分式", "比例"], studentLevel: "高中", expectedScope: "any" },
  // B 方案向外连接（无录制时 mixed-cache/only-cached 下 skip，需 npm run test:real:record 录制）
  { caseId: "learning-plan-圆-结合点", goal: "学习圆", prerequisiteHints: ["点", "线段", "距离", "半径", "直径"], extensionHints: ["三角形", "同心", "内切", "外切", "球", "切线", "四边形"] },
];

function fixturePath(caseId: string): string {
  return path.join(FIXTURE_DIR, `${caseId}.json`);
}

async function loadFixture(caseId: string): Promise<Fixture | null> {
  try {
    return await fse.readJson(fixturePath(caseId));
  } catch {
    return null;
  }
}

async function saveFixture(fx: Fixture): Promise<void> {
  await fse.ensureDir(FIXTURE_DIR);
  await fse.writeJson(fixturePath(fx.case_id), fx, { spaces: 2 });
}

/**
 * 按 realMode 决定用真模型（含录制）还是 mock 回放。
 * 返回 model + 一个 finalize(recordedText?) 回调，record 模式下写 fixture。
 *
 * 模式行为：
 *   - force-real-and-record / force-real：真调 LLM（record 模式写 fixture）
 *   - mixed-cache-test（smoke/CI）：有 fixture 则 0-token 回放；无 fixture 则 skip
 *   - only-cached：有 fixture 回放；无 fixture skip
 *   - refresh：与 only-cached 同行为（回放 fixture，不写盘；本文件自有 fixture 机制，
 *     不走 recorded-responses.json 的 hash 门，故 refresh 下无 hash 可刷）
 */
async function resolveModel(caseId: string): Promise<{
  model: LanguageModelV3;
  recording: ReturnType<typeof createRecordingModel> | null;
  fromCache: boolean;
}> {
  const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
  const fixture = await loadFixture(caseId);

  if (realMode === "only-cached" || realMode === "mixed-cache-test" || realMode === "refresh") {
    if (!fixture) throw new SkipCaseError(caseId);
    return { model: createMockModel({ text: fixture.raw_text }), recording: null, fromCache: true };
  }

  // force-real / force-real-and-record → 真调
  const testConfig = await loadTestConfig();
  if (!testConfig?.real_llm || typeof testConfig.real_llm === "string") {
    throw new Error("Real LLM config missing: set real_llm in test-config.json");
  }
  const recording = createRecordingModel(testConfig.real_llm);
  return { model: recording.model, recording, fromCache: false };
}

async function runCase(spec: CaseSpec, t: any): Promise<void> {
  const { model, recording, fromCache } = await resolveModel(spec.caseId);

  const llmConfig = {
    protocol: "openai" as const,
    provider: "test",
    model: "test",
    api_key: "test",
    base_url: "http://localhost",
  };

  const result = await decomposeLearningGoal(spec.goal, llmConfig, {
    modelOverride: model,
    studentLevel: spec.studentLevel,
  });

  // record 模式：保存真 LLM 原始输出（空响应不写，避免失败运行污染 fixture）
  if (recording && process.env.TEST_REAL_MODE === "force-real-and-record") {
    const rounds = recording.getRecordedRounds();
    const rawText = rounds[0]?.response?.text ?? "";
    if (rawText.trim()) {
      const testConfig = await loadTestConfig();
      const modelName =
        testConfig && typeof testConfig.real_llm !== "string" ? testConfig.real_llm.model : "unknown";
      await saveFixture({
        case_id: spec.caseId,
        recorded_at: new Date().toISOString(),
        model: modelName,
        raw_text: rawText,
      });
    }
  }

  // ---- 断言（08 §2.4 + 09 §4 goal_scope）----
  assert.equal(result.isFallback, false, `LLM 输出应通过校验，不应 fallback。goal=${spec.goal}`);

  // 范围判定断言（09 §4）：expected=too_broad 只断建议；expected=suitable 只断骨架；any 二者自洽
  const expectedScope = spec.expectedScope ?? "suitable";
  const scope = result.goal_scope;

  if (scope === "too_broad") {
    assert.ok(
      result.narrowing_suggestions.length >= 1,
      `too_broad 应给细化建议，实际 [${result.narrowing_suggestions.join("/")}]`,
    );
    assert.equal(result.concepts.length, 0, "too_broad 骨架应为空");
  } else {
    // 1. concepts 3-8
    assert.ok(
      result.concepts.length >= 3 && result.concepts.length <= 8,
      `concepts 应 3-8 个，实际 ${result.concepts.length}`,
    );

    // 7. schema 校验通过（逐段）
    for (const c of result.concepts) {
      assert.doesNotThrow(() => LearningConceptEntrySchema.parse(c), `concept schema: ${c.concept}`);
    }
    for (const p of result.prerequisites) {
      assert.doesNotThrow(() => PlanPrerequisiteSchema.parse(p), `prerequisite schema: ${p.concept}`);
    }
    for (const a of result.applications) {
      assert.doesNotThrow(() => PlanApplicationSchema.parse(a), `application schema: ${a.title}`);
    }

    // 3. depends_on / parent_id 引用都在 concepts 中
    const ids = new Set(result.concepts.map((c) => c.id));
    for (const c of result.concepts) {
      if (c.parent_id !== null) {
        assert.ok(ids.has(c.parent_id), `parent_id ${c.parent_id} 不在 concepts 中`);
      }
      for (const dep of c.depends_on) {
        assert.ok(ids.has(dep), `depends_on ${dep} 不在 concepts 中`);
      }
    }

    // 4. 目标概念存在且 is_prerequisite=false（目标放 concepts 最后）
    const last = result.concepts[result.concepts.length - 1];
    assert.equal(last.is_prerequisite, false, "目标概念 is_prerequisite 应为 false");

    // 2. 含合理前置（子串模糊匹配）
    assert.ok(result.prerequisites.length >= 2, `前置应 >=2，实际 ${result.prerequisites.length}`);
    const preText = result.prerequisites.map((p) => p.concept).join(" ");
    const hit = spec.prerequisiteHints.some((h) => preText.includes(h));
    assert.ok(
      hit,
      `前置 [${preText}] 未命中预期线索 [${spec.prerequisiteHints.join("/")}]`,
    );

    // 5. overview.purpose 非空
    assert.ok(result.overview.purpose.trim().length > 0, "overview.purpose 非空");

    // 6b. extensions（B 方案）：仅 extensionHints 用例断言（老录制无 extensions 键，不断言）
    if (spec.extensionHints) {
      assert.ok(result.extensions.length >= 1, `extensions 应 >=1，实际 ${result.extensions.length}`);
      const outsideText = result.extensions.flatMap((e) => e.outside).join(" ");
      const outsideHit = spec.extensionHints.some((h) => outsideText.includes(h));
      assert.ok(
        outsideHit,
        `extensions.outside [${outsideText}] 未命中预期线索 [${spec.extensionHints.join("/")}]`,
      );
      const extIds = new Set(result.extensions.map((e) => e.id));
      assert.equal(extIds.size, result.extensions.length, "extension id 应唯一");
      const conceptIds = new Set(result.concepts.map((c) => c.id));
      for (const e of result.extensions) {
        for (const r of e.relates_to) {
          assert.ok(conceptIds.has(r), `extension.relates_to ${r} 不在 concepts 中`);
        }
      }
    }

    // 6. applications >=1 且 involves 引用合法
    assert.ok(result.applications.length >= 1, "applications 至少 1 条");
    for (const app of result.applications) {
      for (const inv of app.involves) {
        assert.ok(result.concepts.some((c) => c.id === inv), `application.involves ${inv} 不在 concepts 中`);
      }
    }
  }

  // 期望范围与实际范围一致（any 除外）
  if (expectedScope !== "any") {
    assert.equal(scope, expectedScope, `goal_scope 期望 ${expectedScope}，实际 ${scope}`);
  }

  // 诊断输出（便于回填实验结果）
  console.log(`\n[${spec.caseId}]${fromCache ? " (cached)" : " (real)"}`);
  console.log(`  goal_scope: ${scope}${expectedScope === "any" ? " (观察用例)" : ""}`);
  if (scope === "too_broad") {
    console.log(`  narrowing_suggestions: ${result.narrowing_suggestions.join(" | ")}`);
  } else {
    console.log(`  purpose: ${result.overview.purpose}`);
    console.log(`  prerequisites: ${result.prerequisites.map((p) => p.concept).join(" → ")}`);
    console.log(`  concepts: ${result.concepts.map((c) => `${c.id}${c.is_prerequisite ? "(前)" : ""}`).join(" → ")}`);
    console.log(`  applications: ${result.applications.map((a) => `${a.title}[${a.involves.join(",")}]`).join("; ")}`);
    if (result.extensions.length > 0) {
      console.log(`  extensions: ${result.extensions.map((e) => `${e.title}(${e.kind})[${e.outside.join(",")}]`).join("; ")}`);
    }
  }
}

describe("learning-plan decompose (real LLM)", () => {
  for (const spec of CASES) {
    it(`real: ${spec.caseId}`, async (t) => {
      try {
        await runCase(spec, t);
      } catch (err) {
        if (err instanceof SkipCaseError) {
          t.skip(err.message);
          return;
        }
        throw err;
      }
    });
  }
});
