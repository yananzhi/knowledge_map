/**
 * tool-slots.test.ts — M11-D1 槽位装配表 + 声明保真（TC-M11-1/2/3/4/9/10）。
 *
 * 覆盖：未知槽位大声拒绝（不静默少载）；三种形态（零工具 / 单组 / 多组）的装配结果；
 * `copyDef` 保真（漏拷 = 静默零工具的陷阱）；同源守卫四字段。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { loadSkillToolGroups, knownToolSlots, SKILL_TOOL_SLOTS } from "./tool-slots.js";
import { createSkillAssemblyTable, BUILTIN_SKILL_ENTRIES, SKILL_ASSEMBLY } from "./assembly-table.js";
import { createSkillRegistry } from "./loader.js";
import { BATCH_SKILL } from "./batch/definition.js";
import { LEARNING_SKILL } from "./learning/definition.js";
import { RECAP_SKILL } from "./recap/definition.js";
import { SKILL_AUTHOR_SKILL } from "./skill-author/definition.js";
import { SkillsService } from "../../services/skills-service.js";
import type { SkillDefinition } from "./types.js";
import type { ToolContext } from "../tools/context.js";
import { MapService } from "../../services/map-service.js";
import { ProfileService } from "../../services/profile-service.js";
import { LearningPlanService } from "../../services/learning-plan-service.js";
import type { BatchJobToolDeps } from "../orchestrator/batch-job-tools.js";
import type { LLMConfig } from "../../services/llm/llm.js";

const DATA_DIR = path.join(process.cwd(), "data-test-m11-nonexistent");
const LLM_CONFIG: LLMConfig = {
  protocol: "openai", provider: "mock", model: "mock-model",
  api_key: "mock-key", base_url: "http://mock", max_tokens: 4096,
};
const BATCH_DEPS: BatchJobToolDeps = { userId: "u1", dataDir: DATA_DIR, llmConfig: LLM_CONFIG };
/** 最小可用的 ToolContext（learning/bridge 工厂会读 learningPlanService/profileService）。 */
const MAP_SERVICE = new MapService(DATA_DIR);
const LOAD_CTX = {
  toolCtx: {
    userId: "u1",
    dataDir: DATA_DIR,
    mapService: MAP_SERVICE,
    profileService: new ProfileService(MAP_SERVICE),
    learningPlanService: new LearningPlanService(MAP_SERVICE),
    // skill-authoring 槽位经 DI 取服务（见 tools/context.ts 该字段注释）
    skillsService: new SkillsService(DATA_DIR),
  } as unknown as ToolContext,
  batchJobDeps: BATCH_DEPS,
};

describe("M11-D1 槽位表", () => {
  it("TC-M11-1 未知槽位抛错（含已知槽位清单，禁止静默少载）", () => {
    assert.throws(
      () => loadSkillToolGroups(["nope"], LOAD_CTX),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return msg.includes('未知槽位 "nope"') && msg.includes("learning");
      },
    );
    // 表构建期同样当红（不等装配期）
    assert.throws(
      () => createSkillAssemblyTable([{ definition: { manifest: { name: "x", description: "d", version: 1 }, instructions: "i", toolGroups: ["nope"] }, delegationRank: 1 }]),
      /未知工具槽位 "nope"/,
    );
  });

  it("零槽位：缺席 / 空数组 ⇒ 空工具集（不抛）", () => {
    assert.deepEqual(Object.keys(loadSkillToolGroups(undefined, LOAD_CTX)), []);
    assert.deepEqual(Object.keys(loadSkillToolGroups([], LOAD_CTX)), []);
  });

  it("TC-M11-2 单工具形态：recap 声明 [\"content-search\"] ⇒ 1 件 search_content", () => {
    assert.deepEqual(RECAP_SKILL.toolGroups, ["content-search"]);
    assert.deepEqual(SKILL_ASSEMBLY.get("recap")?.toolLoaders?.map((l) => l.slot), ["content-search"]);
    assert.deepEqual(SKILL_ASSEMBLY.loadSkillsFor("recap"), ["recap"]);
    assert.deepEqual(Object.keys(loadSkillToolGroups(RECAP_SKILL.toolGroups, LOAD_CTX)), ["search_content"]);
  });

  it("TC-M11-3 单组形态：batch 声明 [\"batch-job\"] ⇒ 5 件且无 activate_skill 相关", () => {
    assert.deepEqual(BATCH_SKILL.toolGroups, ["batch-job"]);
    const tools = loadSkillToolGroups(BATCH_SKILL.toolGroups, LOAD_CTX);
    assert.deepEqual(Object.keys(tools), ["start_batch", "query_batch", "cancel_batch", "list_batches", "resume_batch_handoff"]);
  });

  it("TC-M11-4 多组形态：learning 声明 [\"learning\",\"bridge\"] ⇒ 8+3，数组序即装配序", () => {
    assert.deepEqual(LEARNING_SKILL.toolGroups, ["learning", "bridge"]);
    const keys = Object.keys(loadSkillToolGroups(LEARNING_SKILL.toolGroups, LOAD_CTX));
    assert.equal(keys.length, 11);
    assert.equal(keys[0], "decompose_learning_goal");
    assert.equal(keys[7], "list_learning_plans");
    assert.equal(keys[8], "freeze_plan_for_build");
    assert.equal(keys[10], "confirm_plan_build");
  });

  it("槽位表包含物理顺序工具；knownToolSlots 可诊断", () => {
    assert.deepEqual(Object.keys(SKILL_TOOL_SLOTS), ["physics-order", "learning", "bridge", "batch-job", "skill-authoring", "html-authoring", "quiz", "content-search"]);
    assert.deepEqual([...knownToolSlots()], ["physics-order", "learning", "bridge", "batch-job", "skill-authoring", "html-authoring", "quiz", "content-search"]);
  });

  it("TC-M11-5 单组形态：skill-author 声明 [\"skill-authoring\"] ⇒ 3 件（list/read/save）", () => {
    assert.deepEqual(SKILL_AUTHOR_SKILL.toolGroups, ["skill-authoring"]);
    const tools = loadSkillToolGroups(SKILL_AUTHOR_SKILL.toolGroups, LOAD_CTX);
    assert.deepEqual(Object.keys(tools), ["list_skills", "read_user_skill", "save_user_skill"]);
    // 依赖注入校验：缺 ctx.skillsService 时大声拒绝（不静默少载）
    assert.throws(
      () => loadSkillToolGroups(["skill-authoring"], { toolCtx: { ...LOAD_CTX.toolCtx, skillsService: undefined } as unknown as ToolContext }),
      /skillsService/,
    );
  });

  it("batch-job 槽位缺 batchJobDeps 时抛错（接线缺失不静默）", () => {
    assert.throws(
      () => loadSkillToolGroups(["batch-job"], { toolCtx: LOAD_CTX.toolCtx }),
      /batchJobDeps/,
    );
  });

  it("TC-M11-9 copyDef 保真：注册后取回 toolGroups 深等；缺席不引入多余键", () => {
    const registry = createSkillRegistry();
    const withGroups: SkillDefinition = {
      manifest: { name: "g1", description: "d", version: 1 },
      instructions: "i",
      toolGroups: ["learning", "bridge"],
    };
    const withoutGroups: SkillDefinition = {
      manifest: { name: "g2", description: "d", version: 1 },
      instructions: "i",
    };
    registry.register(withGroups);
    registry.register(withoutGroups);
    assert.deepEqual(registry.get("g1")?.toolGroups, ["learning", "bridge"]);
    assert.equal(registry.get("g2")?.toolGroups, undefined);
    assert.ok(!Object.prototype.hasOwnProperty.call(registry.get("g2") ?? {}, "toolGroups"), "缺席不写键");
    // 注册表内部拷贝与外部数组解耦（改外部不影响表）
    const external = ["batch-job"];
    registry.register({ manifest: { name: "g3", description: "d", version: 1 }, instructions: "i", toolGroups: external });
    (external as string[]).push("learning");
    assert.deepEqual(registry.get("g3")?.toolGroups, ["batch-job"]);
  });

  it("TC-M11-10 同源守卫覆盖 toolGroups（四字段）——由装配表条目派生一致性保证", () => {
    // 表内三定义与 registry 注册的三定义同源（同一对象引用）⇒ 不抛
    const registry = createSkillRegistry();
    for (const e of BUILTIN_SKILL_ENTRIES) registry.register(e.definition);
    assert.deepEqual(registry.get("batch")?.toolGroups, ["batch-job"]);
    assert.deepEqual(registry.get("learning")?.toolGroups, ["learning", "bridge"]);
    // 文件源（.md）解析不出 toolGroups ⇒ 与内置同名恒被判异义（由内置保护先跳过，行为不变）
    const fileLike: SkillDefinition = {
      manifest: { name: "batch", description: BATCH_SKILL.manifest.description, version: 1 },
      instructions: BATCH_SKILL.instructions,
      source: "user-file",
      // toolGroups 缺席 = 与内置 [batch-job] 不同
    };
    assert.notDeepEqual(fileLike.toolGroups ?? [], BATCH_SKILL.toolGroups ?? []);
  });
});
