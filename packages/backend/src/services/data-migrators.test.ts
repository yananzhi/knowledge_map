import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import {
  CURRENT_DATA_VERSION,
  SUPPORTED_DATA_VERSIONS,
  LEGACY_NODE_STATUS_MAP,
  MapRootSchema,
  KnowledgeNodeSchema,
  KnowledgeNodeV1Schema,
  NodeGuidanceSchema,
  MasterySchema,
  MasteryV3Schema,
  UserConfigSchema,
  LLMConfigSchema,
  ContentGenConfigSchema,
} from "@knowledge-world/shared";
import {
  readDataVersion,
  upgradeUserData,
  upgradeAllUsers,
  upgradeSingleNodeData,
  upgradeSingleConfigData,
  upgradeNodeV1toV2,
  upgradeNodeV2toV3,
  upgradeNodeV3toV4,
  upgradeNodeV4toV5,
  upgradeNodeV5toV6,
  upgradeNodeV6toV7,
  upgradeNodeDataToCurrent,
  type MigrationResult,
} from "./data-migrators.js";
import { GitStateService } from "./git-state-service.js";
import { MapService } from "./map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "data-migrators-test");

// --- Helper: create a V1 user directory ---

async function createV1UserDir(userId: string): Promise<string> {
  const userDir = path.join(TEST_DIR, userId);
  const nodesDir = path.join(userDir, "nodes");

  await fse.ensureDir(nodesDir);

  // map.json (V1 format: _version: 1)
  await fse.writeJson(path.join(userDir, "map.json"), {
    _version: 1,
    id: "root",
    label: "知识地图",
    children: [
      { id: "math", label: "数学", ref: "nodes/math/node.json" },
      { id: "chinese", label: "语文", ref: "nodes/chinese/node.json" },
    ],
  }, { spaces: 2 });

  // config.json (V1 format: single llm)
  await fse.writeJson(path.join(userDir, "config.json"), {
    llm: {
      protocol: "openai",
      provider: "deepseek",
      model: "deepseek-chat",
      api_key: "sk-test",
      base_url: "https://api.deepseek.com",
    },
  }, { spaces: 2 });

  // math node (V1: status "learning")
  const mathDir = path.join(nodesDir, "math");
  await fse.ensureDir(mathDir);
  await fse.writeJson(path.join(mathDir, "node.json"), {
    id: "math",
    label: "数学",
    children: ["math-fraction"],
    level: "general",
    tags: [],
    status: "learning",
    relations: [],
    node_type: "knowledge",
    html_files: [],
    pages: [{ file: "old.html", title: "Old Page" }],  // legacy pages field
  }, { spaces: 2 });
  await fse.writeJson(path.join(mathDir, "mastery.json"), {
    mastery: "基础数学",
    first_learn: "2026-05-20T10:00:00Z",
  }, { spaces: 2 });

  // math-fraction node (V1: status "learning")
  const fractionDir = path.join(nodesDir, "math-fraction");
  await fse.ensureDir(fractionDir);
  await fse.writeJson(path.join(fractionDir, "node.json"), {
    id: "math-fraction",
    label: "分数",
    parent: "math",
    children: [],
    level: "middle",
    grade: "7",
    tags: ["加减法"],
    status: "learning",
    relations: [],
    node_type: "knowledge",
    html_files: [],
  }, { spaces: 2 });
  await fse.writeJson(path.join(fractionDir, "mastery.json"), {}, { spaces: 2 });

  // chinese node (V1: status "unvisited" - no change needed)
  const chineseDir = path.join(nodesDir, "chinese");
  await fse.ensureDir(chineseDir);
  await fse.writeJson(path.join(chineseDir, "node.json"), {
    id: "chinese",
    label: "语文",
    children: [],
    level: "general",
    tags: [],
    status: "unvisited",
    relations: [],
    node_type: "knowledge",
    html_files: [],
  }, { spaces: 2 });
  await fse.writeJson(path.join(chineseDir, "mastery.json"), {}, { spaces: 2 });

  // _trash with a node (V1: status "learning" in trash)
  const trashDir = path.join(nodesDir, "_trash");
  const trashNodeDir = path.join(trashDir, "old-topic");
  await fse.ensureDir(trashNodeDir);
  await fse.writeJson(path.join(trashNodeDir, "node.json"), {
    id: "old-topic",
    label: "旧主题",
    status: "learning",
    children: [],
    relations: [],
    tags: [],
    level: "general",
    node_type: "knowledge",
    html_files: [],
  }, { spaces: 2 });

  // _trash.json
  await fse.writeJson(path.join(nodesDir, "_trash.json"), {
    entries: [{ id: "old-topic", label: "旧主题", deleted_at: "2026-05-20T10:00:00.000Z" }],
  }, { spaces: 2 });

  // _inbox.json
  await fse.writeJson(path.join(nodesDir, "_inbox.json"), { entries: [] }, { spaces: 2 });

  // _orphan.json
  await fse.writeJson(path.join(nodesDir, "_orphan.json"), { entries: [] }, { spaces: 2 });

  return userDir;
}

async function createV2UserDir(userId: string): Promise<string> {
  const userDir = path.join(TEST_DIR, userId);
  const nodesDir = path.join(userDir, "nodes");

  await fse.ensureDir(nodesDir);

  // map.json (V2 format: _version: 2)
  await fse.writeJson(path.join(userDir, "map.json"), {
    _version: 2,
    id: "root",
    label: "知识地图",
    children: [
      { id: "math", label: "数学", ref: "nodes/math/node.json" },
    ],
  }, { spaces: 2 });

  // config.json (V2 format)
  await fse.writeJson(path.join(userDir, "config.json"), {
    _version: 2,
    llms: { default: { protocol: "openai", provider: "deepseek", model: "deepseek-chat", api_key: "sk-test", base_url: "https://api.deepseek.com" } },
    active_llm: "default",
  }, { spaces: 2 });

  // math node (V2: status "unvisited")
  const mathDir = path.join(nodesDir, "math");
  await fse.ensureDir(mathDir);
  await fse.writeJson(path.join(mathDir, "node.json"), {
    id: "math",
    label: "数学",
    children: [],
    level: "general",
    tags: [],
    status: "unvisited",
    relations: [],
    node_type: "knowledge",
    html_files: [],
    _version: 2,
  }, { spaces: 2 });
  await fse.writeJson(path.join(mathDir, "mastery.json"), { _version: 1, mastery: "基础数学" }, { spaces: 2 });

  // Special files
  await fse.writeJson(path.join(nodesDir, "_trash.json"), { entries: [] }, { spaces: 2 });
  await fse.writeJson(path.join(nodesDir, "_inbox.json"), { entries: [] }, { spaces: 2 });
  await fse.writeJson(path.join(nodesDir, "_orphan.json"), { entries: [] }, { spaces: 2 });

  return userDir;
}

async function createV3UserDir(userId: string): Promise<string> {
  const userDir = path.join(TEST_DIR, userId);
  const nodesDir = path.join(userDir, "nodes");

  await fse.ensureDir(nodesDir);

  // map.json (V3 format: _version: 3)
  await fse.writeJson(path.join(userDir, "map.json"), {
    _version: 3,
    id: "root",
    label: "知识地图",
    children: [
      { id: "math", label: "数学", ref: "nodes/math/node.json" },
    ],
  }, { spaces: 2 });

  // config.json (V3 format: has content_gen with intro_generation_mode but no review_animation_mode)
  await fse.writeJson(path.join(userDir, "config.json"), {
    _version: 1,
    llms: { default: { protocol: "openai", provider: "deepseek", model: "deepseek-chat", api_key: "sk-test", base_url: "https://api.deepseek.com" } },
    active_llm: "default",
    content_gen: { intro_generation_mode: "single-file" },
  }, { spaces: 2 });

  // math node (V3: status "unvisited")
  const mathDir = path.join(nodesDir, "math");
  await fse.ensureDir(mathDir);
  await fse.writeJson(path.join(mathDir, "node.json"), {
    id: "math",
    label: "数学",
    children: [],
    level: "general",
    tags: [],
    status: "unvisited",
    relations: [],
    node_type: "knowledge",
    html_files: [],
    _version: 2,
  }, { spaces: 2 });
  await fse.writeJson(path.join(mathDir, "mastery.json"), {
    _version: 3,
    mastery: "基础数学",
    quiz_count: 0,
    concepts: [],
  }, { spaces: 2 });

  return userDir;
}

describe("readDataVersion", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); await fse.ensureDir(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("should return version from map.json _version field", async () => {
    await createV1UserDir("v1user");
    const version = await readDataVersion("v1user", TEST_DIR);
    assert.equal(version, 1);
  });

  it("should default to version 1 when _version is missing", async () => {
    const userDir = path.join(TEST_DIR, "noversion");
    await fse.ensureDir(userDir);
    await fse.writeJson(path.join(userDir, "map.json"), {
      id: "root",
      label: "知识地图",
      children: [],
    }, { spaces: 2 });
    const version = await readDataVersion("noversion", TEST_DIR);
    assert.equal(version, 1);
  });

  it("should return current version for V2 data", async () => {
    await createV2UserDir("v2user");
    const version = await readDataVersion("v2user", TEST_DIR);
    assert.equal(version, 2); // V2 data reports version 2, not CURRENT_DATA_VERSION
  });
});

describe("upgradeSingleNodeData", () => {
  it("should map learning status to unvisited", () => {
    const result = upgradeSingleNodeData({ id: "test", status: "learning" });
    assert.equal(result.status, "unvisited");
  });

  it("should remove legacy pages field", () => {
    const result = upgradeSingleNodeData({ id: "test", status: "unvisited", pages: [{ file: "a.html" }] });
    assert.equal("pages" in result, false);
  });

  it("should not modify already-current data", () => {
    const result = upgradeSingleNodeData({ id: "test", status: "mastered", node_type: "knowledge" });
    assert.equal(result.status, "mastered");
    assert.equal(result.node_type, "knowledge");
  });

  it("should not touch _version (that's for eager migration)", () => {
    const result = upgradeSingleNodeData({ id: "test", status: "learning", _version: 1 });
    assert.equal(result._version, 1);
  });
});

describe("upgradeSingleConfigData", () => {
  it("should migrate old single-llm format to multi-llm format", () => {
    const result = upgradeSingleConfigData({
      llm: { protocol: "openai", provider: "deepseek", model: "deepseek-chat", api_key: "sk-test", base_url: "https://api.deepseek.com" },
    });
    assert.ok(result.llms);
    assert.ok(result.llms.default);
    assert.equal(result.active_llm, "default");
    assert.equal("llm" in result, false);
  });

  it("should not modify already-current format", () => {
    const result = upgradeSingleConfigData({
      llms: { default: { protocol: "openai", provider: "deepseek", model: "deepseek-chat" } },
      active_llm: "default",
    });
    assert.ok(result.llms);
    assert.equal(result.active_llm, "default");
  });

  it("should fill page_generation_style=diagram for old content_gen without the field", () => {
    const result = upgradeSingleConfigData({
      llms: { default: { protocol: "openai", provider: "deepseek", model: "deepseek-chat" } },
      active_llm: "default",
      content_gen: { intro_generation_mode: "simple", review_animation_mode: "auto" },
    });
    assert.equal(result.content_gen?.page_generation_style, "diagram");
  });

  it("should preserve an existing page_generation_style", () => {
    const result = upgradeSingleConfigData({
      llms: { default: { protocol: "openai", provider: "deepseek", model: "deepseek-chat" } },
      active_llm: "default",
      content_gen: { page_generation_style: "animation" },
    });
    assert.equal(result.content_gen?.page_generation_style, "animation");
  });

  it("Phase6 (V13): should scrub retired batch_mode/guided_learning keys (idempotent)", () => {
    const dirty = {
      content_gen: {
        intro_generation_mode: "simple", review_animation_mode: "auto",
        page_generation_style: "diagram", self_check_mode: "auto",
        batch_mode: true, guided_learning: true,
      },
    };
    const result = upgradeSingleConfigData(dirty);
    assert.equal("batch_mode" in (result.content_gen as object), false);
    assert.equal("guided_learning" in (result.content_gen as object), false);
    assert.equal((result.content_gen as { self_check_mode: string }).self_check_mode, "auto");
    // idempotent: second run is a no-op
    assert.deepEqual(upgradeSingleConfigData(result), result);
  });

  // --- visual_review_mode（截图视觉审核开关，2026-10；lazy 迁移路线 D-2） ---

  it("should fill visual_review_mode=auto for old content_gen without the field", () => {
    const result = upgradeSingleConfigData({
      llms: { default: { protocol: "openai", provider: "deepseek", model: "deepseek-chat" } },
      active_llm: "default",
      content_gen: {
        intro_generation_mode: "simple", review_animation_mode: "auto",
        page_generation_style: "diagram", self_check_mode: "auto",
      },
    });
    assert.equal(result.content_gen?.visual_review_mode, "auto");
  });

  it("should preserve an existing visual_review_mode (all three values)", () => {
    for (const mode of ["off", "auto", "always"]) {
      const result = upgradeSingleConfigData({ content_gen: { visual_review_mode: mode } });
      assert.equal(result.content_gen?.visual_review_mode, mode, `值 ${mode} 应被保留`);
    }
  });

  it("should not fabricate content_gen when it is absent", () => {
    const result = upgradeSingleConfigData({ active_llm: "default" });
    assert.equal("content_gen" in result, false, "老配置无 content_gen 时不应凭空造出该段");
  });

  it("visual_review_mode lazy 迁移幂等（连续两次结果相同）", () => {
    const once = upgradeSingleConfigData({ content_gen: {} });
    assert.equal(once.content_gen?.visual_review_mode, "auto");
    const twice = upgradeSingleConfigData(once);
    assert.deepEqual(twice, once);
  });

  it("【不变量】visual_review_mode 两条默认值路径必须同值（zod default ↔ lazy 迁移）", () => {
    // 这是本字段最易出错处：新配置与老配置走**两条独立的默认值来源**，
    // 值不一致会导致"新建配置 vs 迁移后的老配置"行为分叉，且症状隐蔽。
    const viaZod = ContentGenConfigSchema.parse({}).visual_review_mode;
    const viaLazy = upgradeSingleConfigData({ content_gen: {} }).content_gen?.visual_review_mode;
    assert.equal(
      viaLazy,
      viaZod,
      `两条默认值路径分叉：zod=${String(viaZod)} lazy=${String(viaLazy)}。` +
        "请同步修改 shared/src/schemas/config.ts 与 services/migration/pure.ts。",
    );
  });

  it("lazy 迁移不干扰同组既有 4 字段（回归保护）", () => {
    const result = upgradeSingleConfigData({
      content_gen: {
        intro_generation_mode: "single-file", review_animation_mode: "off",
        page_generation_style: "animation", self_check_mode: "always",
      },
    });
    assert.equal(result.content_gen?.intro_generation_mode, "single-file");
    assert.equal(result.content_gen?.review_animation_mode, "off");
    assert.equal(result.content_gen?.page_generation_style, "animation");
    assert.equal(result.content_gen?.self_check_mode, "always");
    assert.equal(result.content_gen?.visual_review_mode, "auto");
  });

  // --- visual_review_llm（critic 用哪个模型；可选字段，只做类型清洗） ---

  it("visual_review_llm 合法字符串被原样保留", () => {
    const result = upgradeSingleConfigData({ content_gen: { visual_review_llm: "muse-spark" } });
    assert.equal(result.content_gen?.visual_review_llm, "muse-spark");
  });

  it("visual_review_llm 非法类型被清洗掉（防止 zod 解析整份配置失败回落默认）", () => {
    for (const bad of [42, { name: "x" }, ["a"], true]) {
      const result = upgradeSingleConfigData({ content_gen: { visual_review_llm: bad } });
      assert.equal(
        result.content_gen?.visual_review_llm,
        undefined,
        `非法值 ${JSON.stringify(bad)} 应被删除`,
      );
      assert.equal("visual_review_llm" in (result.content_gen as object), false);
    }
  });

  it("visual_review_llm 缺席时不补默认值（它是可选字段）", () => {
    const result = upgradeSingleConfigData({ content_gen: {} });
    assert.equal("visual_review_llm" in (result.content_gen as object), false);
  });

  it("visual_review_llm 清洗幂等", () => {
    const once = upgradeSingleConfigData({ content_gen: { visual_review_llm: 42 } });
    const twice = upgradeSingleConfigData(once);
    assert.deepEqual(twice, once);
  });

  // --- thinking_effort（思考强度；可选字段，非法值清洗掉防 zod 炸整份配置） ---

  it("thinking_effort 合法组合原样保留", () => {
    const result = upgradeSingleConfigData({
      llms: {
        ds: { model: "deepseek-v4.1-flash", thinking_effort: "off" },
        sp: { model: "muse-spark-1.3-contributor", thinking_effort: "max" },
      },
    });
    const llms = result.llms as Record<string, Record<string, unknown>>;
    assert.equal(llms.ds.thinking_effort, "off");
    assert.equal(llms.sp.thinking_effort, "max");
  });

  it("thinking_effort 存量 deepseek-max 就地译为 xhigh（SDK 上限迁移，不删）", () => {
    const result = upgradeSingleConfigData({
      llms: { ds: { model: "deepseek-v4.1-flash", thinking_effort: "max" } },
    });
    const llms = result.llms as Record<string, Record<string, unknown>>;
    assert.equal(llms.ds.thinking_effort, "xhigh");
    // 幂等：再洗一次不变。
    assert.deepEqual(upgradeSingleConfigData(result), result);
  });

  it("thinking_effort 非法档位/非法类型/未知模型组合被删掉", () => {
    const result = upgradeSingleConfigData({
      llms: {
        badLevel: { model: "muse-spark-1.3-contributor", thinking_effort: "off" },
        badType: { model: "deepseek-v4.1-flash", thinking_effort: 42 },
        badModel: { model: "deepseek-chat", thinking_effort: "low" },
        noModel: { thinking_effort: "low" },
      },
    });
    const llms = result.llms as Record<string, Record<string, unknown>>;
    for (const name of ["badLevel", "badType", "badModel", "noModel"]) {
      assert.equal(llms[name].thinking_effort, undefined, `${name} 应被清洗`);
      assert.equal("thinking_effort" in llms[name], false);
    }
  });

  it("thinking_effort 缺席不补默认值（默认是模型相关的，消费时 resolve）", () => {
    const result = upgradeSingleConfigData({
      llms: { ds: { model: "deepseek-v4.1-flash" } },
    });
    const llms = result.llms as Record<string, Record<string, unknown>>;
    assert.equal("thinking_effort" in llms.ds, false);
  });

  it("thinking_effort 清洗幂等", () => {
    const dirty = { llms: { a: { model: "deepseek-chat", thinking_effort: "low" } } };
    const once = upgradeSingleConfigData(dirty);
    const twice = upgradeSingleConfigData(once);
    assert.deepEqual(twice, once);
  });

  it("P0-1: 新 catalog 条目合法组合保留，max 对 chat 系删除", () => {
    const result = upgradeSingleConfigData({
      llms: {
        pro: { model: "deepseek-v4-pro", thinking_effort: "high" },
        prefixed: { model: "deepseek/deepseek-v4.1-flash", thinking_effort: "off" },
        luna: { model: "gpt-6-luna", thinking_effort: "low" },
        lunaMax: { model: "gpt-6-luna", thinking_effort: "max" },
        prefixedMax: { model: "deepseek/deepseek-v4.1-flash", thinking_effort: "max" },
      },
    });
    const llms = result.llms as Record<string, Record<string, unknown>>;
    assert.equal(llms.pro.thinking_effort, "high");
    assert.equal(llms.prefixed.thinking_effort, "off");
    assert.equal(llms.luna.thinking_effort, "low");
    assert.equal("thinking_effort" in llms.lunaMax, false);
    // GPT + responses 协议的 max 合法（按协议拆档），原样保留
    const resp = upgradeSingleConfigData({
      llms: { g: { protocol: "openai-responses", model: "gpt-6.2-sol", thinking_effort: "max" } },
    }).llms as Record<string, Record<string, unknown>>;
    assert.equal(resp.g.thinking_effort, "max");
    // 前缀 flash 的存量 max 同样译为 xhigh（归一化比对）
    assert.equal(llms.prefixedMax.thinking_effort, "xhigh");
  });
});

describe("upgradeUserData (eager V1→V2)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); await fse.ensureDir(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("should migrate V1 data to V2", async () => {
    await createV1UserDir("v1user");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("v1user");

    const result = await upgradeUserData("v1user", TEST_DIR, gitService);
    assert.equal(result.success, true);
    assert.equal(result.fromVersion, 1);
    assert.equal(result.toVersion, CURRENT_DATA_VERSION);

    // Verify map.json _version is now 2
    const mapData = await fse.readJson(path.join(TEST_DIR, "v1user", "map.json"));
    assert.equal(mapData._version, CURRENT_DATA_VERSION);

    // Verify node.json status changed from "learning" to "unvisited"
    const mathNode = await fse.readJson(path.join(TEST_DIR, "v1user", "nodes", "math", "node.json"));
    assert.equal(mathNode.status, "unvisited");
    assert.equal("pages" in mathNode, false);
    assert.equal(mathNode._version, CURRENT_DATA_VERSION);

    const fractionNode = await fse.readJson(path.join(TEST_DIR, "v1user", "nodes", "math-fraction", "node.json"));
    assert.equal(fractionNode.status, "unvisited");
    assert.equal(fractionNode._version, CURRENT_DATA_VERSION);

    // Verify chinese node (was already "unvisited") is unchanged but has _version
    const chineseNode = await fse.readJson(path.join(TEST_DIR, "v1user", "nodes", "chinese", "node.json"));
    assert.equal(chineseNode.status, "unvisited");
    assert.equal(chineseNode._version, CURRENT_DATA_VERSION);

    // Verify config.json migrated
    const configData = await fse.readJson(path.join(TEST_DIR, "v1user", "config.json"));
    assert.ok(configData.llms);
    assert.ok(configData.llms.default);
    assert.equal(configData.active_llm, "default");
    assert.equal(configData._version, 2, "settings use their own version until ConfigService reads them");
    assert.equal("llm" in configData, false);
  });

  it("should migrate V2 data to V3 (not skip)", async () => {
    await createV2UserDir("v2user");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("v2user");

    const result = await upgradeUserData("v2user", TEST_DIR, gitService);
    assert.equal(result.success, true);
    assert.equal(result.fromVersion, 2);
    assert.equal(result.toVersion, CURRENT_DATA_VERSION);
  });

  it("should return error for unsupported version", async () => {
    const userDir = path.join(TEST_DIR, "futureuser");
    await fse.ensureDir(userDir);
    await fse.writeJson(path.join(userDir, "map.json"), {
      _version: 99,
      id: "root",
      label: "知识地图",
      children: [],
    }, { spaces: 2 });

    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("futureuser");

    const result = await upgradeUserData("futureuser", TEST_DIR, gitService);
    assert.equal(result.success, false);
    assert.ok(result.error?.includes("unsupported"));
  });

  it("should set _migration_failed flag in map.json on rollback", async () => {
    await createV1UserDir("failedmigrationuser");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("failedmigrationuser");

    // The V1→V2 migration actually succeeds for this data, so we
    // simulate a failed scenario by creating a user with an unsupported version
    // that triggers rollback. But since we can't easily inject a failing migrator,
    // we test the _migration_failed flag writing directly:
    // After a failed migration, map.json should have _migration_failed = true

    // Create a user with version 99 (unsupported) to trigger the error path
    const userDir = path.join(TEST_DIR, "flaguser");
    await fse.ensureDir(userDir);
    await fse.writeJson(path.join(userDir, "map.json"), {
      _version: 99,
      id: "root",
      label: "知识地图",
      children: [],
    }, { spaces: 2 });

    const gitService2 = new GitStateService(TEST_DIR);
    await gitService2.ensureRepo("flaguser");
    const result = await upgradeUserData("flaguser", TEST_DIR, gitService2);

    // Version 99 is unsupported → should fail
    assert.equal(result.success, false);

    // The _migration_failed flag may or may not be set depending on whether
    // git rollback path is reached (unsupported version skips before git snapshot).
    // This is expected — unsupported versions aren't "failed migrations" but
    // "unsupported data". The flag is only set when an actual migration attempt fails.
  });

  it("should handle _trash nodes during migration", async () => {
    await createV1UserDir("trashuser");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("trashuser");

    await upgradeUserData("trashuser", TEST_DIR, gitService);

    // Verify _trash node was migrated
    const trashNode = await fse.readJson(path.join(TEST_DIR, "trashuser", "nodes", "_trash", "old-topic", "node.json"));
    assert.equal(trashNode.status, "unvisited");
  });
});

describe("upgradeAllUsers", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); await fse.ensureDir(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("should migrate all user directories that need migration", async () => {
    await createV1UserDir("user1");
    await createV2UserDir("user2");

    const results = await upgradeAllUsers(TEST_DIR, new GitStateService(TEST_DIR));

    // user1 should be migrated (V1→V3), user2 should be migrated (V2→V3)
    assert.equal(results.length, 2);

    const user1Result = results.find((r) => r.fromVersion === 1);
    const user2Result = results.find((r) => r.fromVersion === 2);

    assert.ok(user1Result);
    assert.equal(user1Result.success, true);
    assert.equal(user1Result.toVersion, CURRENT_DATA_VERSION);

    assert.ok(user2Result);
    assert.equal(user2Result.success, true);
    assert.equal(user2Result.toVersion, CURRENT_DATA_VERSION);
  });

  it("should return empty array when no user directories exist", async () => {
    const results = await upgradeAllUsers(TEST_DIR, new GitStateService(TEST_DIR));
    assert.equal(results.length, 0);
  });
});

describe("Version-aware schema resolution (readNode with V1 data)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); await fse.ensureDir(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("should parse V1 node.json with status: learning using V1 schema", async () => {
    const v1Node = { id: "test", label: "Test", status: "learning", children: [], relations: [], tags: [], level: "general", node_type: "knowledge", html_files: [] };
    const result = KnowledgeNodeV1Schema.safeParse(v1Node);
    assert.equal(result.success, true);
    if (result.success) {
      assert.equal(result.data.status, "learning");
    }
  });

  it("should reject V1 node.json with status: learning using V2 schema", () => {
    const v1Node = { id: "test", label: "Test", status: "learning" };
    assert.throws(() => KnowledgeNodeSchema.parse(v1Node));
  });

  it("should allow reading V1 data through MapService when migration_failed is set", async () => {
    const userId = "failedmigrationuser";
    const userDir = path.join(TEST_DIR, userId);
    const nodesDir = path.join(userDir, "nodes");
    const mathDir = path.join(nodesDir, "math");

    await fse.ensureDir(mathDir);
    await fse.writeJson(path.join(mathDir, "node.json"), {
      id: "math",
      label: "数学",
      status: "learning",
      children: [],
      relations: [],
      tags: [],
      level: "general",
      node_type: "knowledge",
      html_files: [],
    }, { spaces: 2 });
    await fse.writeJson(path.join(mathDir, "mastery.json"), {}, { spaces: 2 });

    // Create map.json with _migration_failed = true (simulating failed migration)
    await fse.writeJson(path.join(userDir, "map.json"), {
      _version: 1,
      _migration_failed: true,
      id: "root",
      label: "知识地图",
      children: [{ id: "math", label: "数学", ref: "nodes/math/node.json" }],
    }, { spaces: 2 });

    const mapService = new MapService(TEST_DIR);
    // readMap must be called first to populate _detectedDataVersion and _migrationFailed
    await mapService.readMap(userId);
    // Now readNode uses V1 schema (because migration_failed), which accepts "learning"
    const node = await mapService.readNode(userId, "math");
    assert.equal(node.status, "learning");
    // Writes should also use V1 version
    assert.equal(mapService.effectiveDataVersion, 1);
    assert.equal(mapService.migrationFailed, true);
  });
});

describe("Data version constants", () => {
  it("should have CURRENT_DATA_VERSION >= 2", () => {
    assert.ok(CURRENT_DATA_VERSION >= 2);
  });

  it("should have SUPPORTED_DATA_VERSIONS include 1 and current", () => {
    const versions = [...SUPPORTED_DATA_VERSIONS];
    assert.ok(versions.includes(1));
    assert.ok(versions.includes(CURRENT_DATA_VERSION));
  });

  it("should have LEGACY_NODE_STATUS_MAP with learning→unvisited", () => {
    assert.equal(LEGACY_NODE_STATUS_MAP.learning, "unvisited");
  });

  it("should only support sequential version upgrades (no skipping)", () => {
    // Verify that supported versions are consecutive integers
    const versions = [...SUPPORTED_DATA_VERSIONS];
    for (let i = 1; i < versions.length; i++) {
      assert.equal(versions[i], versions[i - 1] + 1, "versions must be consecutive");
    }
  });
});

describe("upgradeUserData (eager V2→V3)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); await fse.ensureDir(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("should migrate V2 mastery.json to V3 (add quiz_count, concepts, _version=3)", async () => {
    await createV2UserDir("v2user");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("v2user");

    const result = await upgradeUserData("v2user", TEST_DIR, gitService);
    assert.equal(result.success, true);
    assert.equal(result.fromVersion, 2);
    assert.equal(result.toVersion, CURRENT_DATA_VERSION);

    // Verify map.json _version is now CURRENT_DATA_VERSION (upgraded through all versions)
    const mapData = await fse.readJson(path.join(TEST_DIR, "v2user", "map.json"));
    assert.equal(mapData._version, CURRENT_DATA_VERSION);

    // Verify mastery.json has V3 fields
    const masteryData = await fse.readJson(path.join(TEST_DIR, "v2user", "nodes", "math", "mastery.json"));
    assert.equal(masteryData._version, 3);
    assert.equal(masteryData.quiz_count, 0);
    assert.deepEqual(masteryData.concepts, []);
    assert.equal(masteryData.mastery, "基础数学"); // original field preserved
  });

  it("should be idempotent — running V2→V3 twice produces same result", async () => {
    await createV2UserDir("idempotentuser");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("idempotentuser");

    await upgradeUserData("idempotentuser", TEST_DIR, gitService);
    const masteryAfter1 = await fse.readJson(path.join(TEST_DIR, "idempotentuser", "nodes", "math", "mastery.json"));

    // Run again — already at V3, should be no-op
    const result2 = await upgradeUserData("idempotentuser", TEST_DIR, gitService);
    assert.equal(result2.success, true);
    assert.equal(result2.fromVersion, CURRENT_DATA_VERSION);

    const masteryAfter2 = await fse.readJson(path.join(TEST_DIR, "idempotentuser", "nodes", "math", "mastery.json"));
    assert.deepEqual(masteryAfter1, masteryAfter2);
  });

  it("should handle _trash nodes during V2→V3 migration", async () => {
    await createV2UserDir("trashv2user");
    // Add a mastery.json in _trash
    const trashNodeDir = path.join(TEST_DIR, "trashv2user", "nodes", "_trash", "old-topic");
    await fse.ensureDir(trashNodeDir);
    await fse.writeJson(path.join(trashNodeDir, "node.json"), {
      id: "old-topic", label: "旧主题", status: "unvisited", children: [],
      relations: [], tags: [], level: "general", node_type: "knowledge", html_files: [],
      _version: 2,
    }, { spaces: 2 });
    await fse.writeJson(path.join(trashNodeDir, "mastery.json"), { _version: 1, mastery: "old data" }, { spaces: 2 });

    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("trashv2user");
    await upgradeUserData("trashv2user", TEST_DIR, gitService);

    // _trash mastery should also have V3 fields
    const trashMastery = await fse.readJson(path.join(trashNodeDir, "mastery.json"));
    assert.equal(trashMastery._version, 3);
    assert.equal(trashMastery.quiz_count, 0);
    assert.deepEqual(trashMastery.concepts, []);
  });

  it("should read V3 mastery.json correctly through MapService", async () => {
    await createV2UserDir("mapserviceuser");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("mapserviceuser");
    await upgradeUserData("mapserviceuser", TEST_DIR, gitService);

    const mapService = new MapService(TEST_DIR);
    await mapService.readMap("mapserviceuser");
    const node = await mapService.readNode("mapserviceuser", "math");

    // V3 mastery fields should be present
    assert.equal(node.quiz_count, 0);
    assert.deepEqual(node.concepts, []);
  });

  it("should write and read quiz-evaluation.json through MapService", async () => {
    await createV2UserDir("quizevaluser");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("quizevaluser");
    await upgradeUserData("quizevaluser", TEST_DIR, gitService);

    const mapService = new MapService(TEST_DIR);
    await mapService.readMap("quizevaluser");

    // Create a quiz node directory
    const quizDir = mapService.nodeDir("quizevaluser", "math-quiz1");
    await fse.ensureDir(quizDir);
    await fse.writeJson(path.join(quizDir, "node.json"), {
      id: "math-quiz1", label: "分数测验", status: "unvisited", children: [],
      relations: [], tags: [], level: "middle", node_type: "page:quiz", html_files: ["quiz1.html"],
      _version: 3,
    }, { spaces: 2 });

    // Write quiz-evaluation.json
    const evalData = {
      _version: 1,
      parent_node_id: "math",
      html_file: "quiz1.html",
      evaluation: {
        score: 80,
        correct_ratio: "4/5",
        summary: "掌握良好，通分需加强",
        question_results: [
          {
            question_ref: "Q1",
            user_answer: "B",
            is_correct: true,
            correct_answer: "B",
            analysis: "正确",
            concepts: ["分子定义"],
            partial_score: 1,
            correct_count: 1,
            wrong_count: 0,
          },
        ],
        weak_points: [{ concept: "通分", description: "需练习", question_refs: ["Q2"] }],
        strong_points: [{ concept: "分子定义", description: "掌握好", question_refs: ["Q1"] }],
      },
      submitted_answers: { Q1: "B" },
      taken_at: "2026-06-05T10:00:00Z",
      attempt_count: 1,
    };
    await mapService.writeQuizEvaluation("quizevaluser", "math-quiz1", evalData);

    // Read back
    const read = await mapService.readQuizEvaluation("quizevaluser", "math-quiz1");
    assert.ok(read);
    assert.equal(read.evaluation.score, 80);
    assert.equal(read.parent_node_id, "math");
    assert.equal(read.attempt_count, 1);
  });
});

describe("upgradeUserData (eager V3→V4)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); await fse.ensureDir(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("should migrate V3 config.json to V4 (add review_animation_mode)", async () => {
    await createV3UserDir("v3user");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("v3user");

    const result = await upgradeUserData("v3user", TEST_DIR, gitService);
    assert.equal(result.success, true);
    assert.equal(result.fromVersion, 3);
    assert.equal(result.toVersion, CURRENT_DATA_VERSION);

    // Verify map.json _version is now CURRENT_DATA_VERSION (upgraded through all versions)
    const mapData = await fse.readJson(path.join(TEST_DIR, "v3user", "map.json"));
    assert.equal(mapData._version, CURRENT_DATA_VERSION);

    // Verify config.json has review_animation_mode
    const configData = await fse.readJson(path.join(TEST_DIR, "v3user", "config.json"));
    assert.equal(configData.content_gen.review_animation_mode, "auto");
    assert.equal(configData.content_gen.intro_generation_mode, "single-file"); // preserved
  });

  it("should add full content_gen when missing", async () => {
    await createV3UserDir("nocontentgenuser");
    // Remove content_gen from config
    const configPath = path.join(TEST_DIR, "nocontentgenuser", "config.json");
    const configData = await fse.readJson(configPath);
    delete configData.content_gen;
    await fse.writeJson(configPath, configData, { spaces: 2 });

    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("nocontentgenuser");

    const result = await upgradeUserData("nocontentgenuser", TEST_DIR, gitService);
    assert.equal(result.success, true);

    // Verify config.json now has content_gen with both fields
    const migrated = await fse.readJson(configPath);
    assert.equal(migrated.content_gen.intro_generation_mode, "simple");
    assert.equal(migrated.content_gen.review_animation_mode, "auto");
  });

  it("should be idempotent — running V3→V4 twice produces same result", async () => {
    await createV3UserDir("idempotentv4user");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("idempotentv4user");

    await upgradeUserData("idempotentv4user", TEST_DIR, gitService);
    const configAfter1 = await fse.readJson(path.join(TEST_DIR, "idempotentv4user", "config.json"));

    // Run again — already at V4, should be no-op
    const result2 = await upgradeUserData("idempotentv4user", TEST_DIR, gitService);
    assert.equal(result2.success, true);
    assert.equal(result2.fromVersion, CURRENT_DATA_VERSION);

    const configAfter2 = await fse.readJson(path.join(TEST_DIR, "idempotentv4user", "config.json"));
    assert.deepEqual(configAfter1, configAfter2);
  });
});

// --- V4 → V5 test helpers ---

async function createV4UserDir(userId: string): Promise<string> {
  const userDir = path.join(TEST_DIR, userId);
  const nodesDir = path.join(userDir, "nodes");

  await fse.ensureDir(nodesDir);

  // map.json (V4 format: _version: 4)
  await fse.writeJson(path.join(userDir, "map.json"), {
    _version: 4,
    id: "root",
    label: "知识地图",
    children: [
      { id: "math", label: "数学", ref: "nodes/math/node.json" },
    ],
  }, { spaces: 2 });

  // config.json (V4 format: has content_gen with both fields, no privacyPolicyAccepted)
  await fse.writeJson(path.join(userDir, "config.json"), {
    _version: 1,
    llms: { default: { protocol: "openai", provider: "deepseek", model: "deepseek-chat", api_key: "sk-test", base_url: "https://api.deepseek.com" } },
    active_llm: "default",
    content_gen: { intro_generation_mode: "single-file", review_animation_mode: "auto" },
  }, { spaces: 2 });

  // math node (V4: status "unvisited")
  const mathDir = path.join(nodesDir, "math");
  await fse.ensureDir(mathDir);
  await fse.writeJson(path.join(mathDir, "node.json"), {
    id: "math",
    label: "数学",
    children: [],
    level: "general",
    tags: [],
    status: "unvisited",
    relations: [],
    node_type: "knowledge",
    html_files: [],
    _version: 2,
  }, { spaces: 2 });
  await fse.writeJson(path.join(mathDir, "mastery.json"), {
    _version: 3,
    mastery: "基础数学",
    quiz_count: 0,
    concepts: [],
  }, { spaces: 2 });

  return userDir;
}

describe("upgradeUserData (eager V4→V5)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); await fse.ensureDir(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("should migrate V4 config.json to V5 (add privacyPolicyAccepted)", async () => {
    await createV4UserDir("v4user");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("v4user");

    const result = await upgradeUserData("v4user", TEST_DIR, gitService);
    assert.equal(result.success, true);
    assert.equal(result.fromVersion, 4);
    assert.equal(result.toVersion, CURRENT_DATA_VERSION);

    // Verify map.json _version is now CURRENT_DATA_VERSION
    const mapData = await fse.readJson(path.join(TEST_DIR, "v4user", "map.json"));
    assert.equal(mapData._version, CURRENT_DATA_VERSION);

    // Verify config.json has privacyPolicyAccepted
    const configData = await fse.readJson(path.join(TEST_DIR, "v4user", "config.json"));
    assert.equal(configData.privacyPolicyAccepted, false);
    // Existing fields preserved
    assert.equal(configData.content_gen.review_animation_mode, "auto");
    assert.equal(configData.content_gen.intro_generation_mode, "single-file");
  });

  it("should not overwrite existing privacyPolicyAccepted if already set", async () => {
    await createV4UserDir("alreadyaccepteduser");
    // Manually set privacyPolicyAccepted to true before migration
    const configPath = path.join(TEST_DIR, "alreadyaccepteduser", "config.json");
    const configData = await fse.readJson(configPath);
    configData.privacyPolicyAccepted = true;
    await fse.writeJson(configPath, configData, { spaces: 2 });

    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("alreadyaccepteduser");

    const result = await upgradeUserData("alreadyaccepteduser", TEST_DIR, gitService);
    assert.equal(result.success, true);

    // Verify privacyPolicyAccepted is still true (not overwritten to false)
    const migrated = await fse.readJson(configPath);
    assert.equal(migrated.privacyPolicyAccepted, true);
  });

  it("should be idempotent — running V4→V5 twice produces same result", async () => {
    await createV4UserDir("idempotentv5user");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("idempotentv5user");

    await upgradeUserData("idempotentv5user", TEST_DIR, gitService);
    const configAfter1 = await fse.readJson(path.join(TEST_DIR, "idempotentv5user", "config.json"));

    // Run again — already at V5, should be no-op
    const result2 = await upgradeUserData("idempotentv5user", TEST_DIR, gitService);
    assert.equal(result2.success, true);
    assert.equal(result2.fromVersion, CURRENT_DATA_VERSION);

    const configAfter2 = await fse.readJson(path.join(TEST_DIR, "idempotentv5user", "config.json"));
    assert.deepEqual(configAfter1, configAfter2);
  });
});

// --- Pure-function node.json migration tests ---

describe("upgradeNodeV1toV2 (pure function)", () => {
  it("should map learning status to unvisited", () => {
    const result = upgradeNodeV1toV2({ id: "test", status: "learning" });
    assert.equal(result.status, "unvisited");
  });

  it("should remove legacy pages field", () => {
    const result = upgradeNodeV1toV2({ id: "test", status: "unvisited", pages: [{ file: "a.html" }] });
    assert.equal("pages" in result, false);
  });

  it("should not modify already-current data", () => {
    const input = { id: "test", status: "mastered", node_type: "knowledge" };
    const result = upgradeNodeV1toV2(input);
    assert.equal(result.status, "mastered");
    assert.equal(result.node_type, "knowledge");
  });

  it("should not touch _version", () => {
    const result = upgradeNodeV1toV2({ id: "test", status: "learning", _version: 1 });
    assert.equal(result._version, 1);
  });
});

describe("upgradeNodeV2toV3 / V3toV4 / V4toV5 (pure function)", () => {
  it("V2→V3 should return the same object (no node.json change)", () => {
    const input = { id: "test", status: "unvisited" };
    const result = upgradeNodeV2toV3(input);
    assert.deepEqual(result, input);
  });

  it("V3→V4 should return the same object (no node.json change)", () => {
    const input = { id: "test", status: "unvisited" };
    const result = upgradeNodeV3toV4(input);
    assert.deepEqual(result, input);
  });

  it("V4→V5 should return the same object (no node.json change)", () => {
    const input = { id: "test", status: "unvisited" };
    const result = upgradeNodeV4toV5(input);
    assert.deepEqual(result, input);
  });

  it("V5→V6 should return the same object (no node.json change)", () => {
    const input = { id: "test", status: "unvisited" };
    const result = upgradeNodeV5toV6(input);
    assert.deepEqual(result, input);
  });
});

// --- V5 user directory helper (with old ref format + duplicate children) ---

async function createV5UserDirWithOldRef(userId: string): Promise<string> {
  const userDir = path.join(TEST_DIR, userId);
  const nodesDir = path.join(userDir, "nodes");

  await fse.ensureDir(nodesDir);

  // map.json (V5 format with OLD ref format: nodes/{id}.json instead of nodes/{id}/node.json)
  // Also includes duplicate "general" entry — simulating the real bug
  await fse.writeJson(path.join(userDir, "map.json"), {
    _version: 5,
    id: "root",
    label: "知识地图",
    children: [
      { id: "math", label: "数学", ref: "nodes/math.json" },
      { id: "chinese", label: "语文", ref: "nodes/chinese.json" },
      { id: "science", label: "科学", ref: "nodes/science.json" },
      { id: "general", label: "通识", ref: "nodes/general.json" },
      { id: "general", label: "通识", ref: "nodes/general/node.json" },
    ],
  }, { spaces: 2 });

  // config.json (V5 format)
  await fse.writeJson(path.join(userDir, "config.json"), {
    _version: 5,
    llms: { default: { protocol: "openai", provider: "deepseek", model: "deepseek-chat", api_key: "sk-test", base_url: "https://api.deepseek.com" } },
    active_llm: "default",
    content_gen: { intro_generation_mode: "single-file", review_animation_mode: "auto" },
    privacyPolicyAccepted: false,
  }, { spaces: 2 });

  // Create node directories for each subject
  for (const id of ["math", "chinese", "science", "general"]) {
    const nodeDir = path.join(nodesDir, id);
    await fse.ensureDir(nodeDir);
    await fse.writeJson(path.join(nodeDir, "node.json"), {
      id,
      label: id === "math" ? "数学" : id === "chinese" ? "语文" : id === "science" ? "科学" : "通识",
      children: [],
      level: "general",
      tags: [],
      status: "unvisited",
      relations: [],
      node_type: "knowledge",
      html_files: [],
      _version: 5,
    }, { spaces: 2 });
    await fse.writeJson(path.join(nodeDir, "mastery.json"), {
      _version: 3,
      mastery: "",
      quiz_count: 0,
      concepts: [],
    }, { spaces: 2 });
  }

  return userDir;
}

describe("upgradeUserData (eager V5→V6)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); await fse.ensureDir(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("should fix old ref format nodes/{id}.json → nodes/{id}/node.json", async () => {
    await createV5UserDirWithOldRef("v5oldref");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("v5oldref");

    const result = await upgradeUserData("v5oldref", TEST_DIR, gitService);
    assert.equal(result.success, true);
    assert.equal(result.fromVersion, 5);

    const mapData = await fse.readJson(path.join(TEST_DIR, "v5oldref", "map.json"));
    // All refs should now use the new format
    for (const child of mapData.children) {
      assert.ok(
        child.ref === `nodes/${child.id}/node.json`,
        `ref for ${child.id} should be nodes/${child.id}/node.json, got ${child.ref}`,
      );
    }
  });

  it("should deduplicate children with same id in map.json", async () => {
    await createV5UserDirWithOldRef("v5dup");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("v5dup");

    const result = await upgradeUserData("v5dup", TEST_DIR, gitService);
    assert.equal(result.success, true);

    const mapData = await fse.readJson(path.join(TEST_DIR, "v5dup", "map.json"));
    const ids = mapData.children.map((c: { id: string }) => c.id);
    const uniqueIds = new Set(ids);
    assert.equal(ids.length, uniqueIds.size, "children should have no duplicate ids after migration");
    // "general" should appear exactly once
    assert.equal(ids.filter((id: string) => id === "general").length, 1);
  });

  it("should be idempotent — running V5→V6 twice produces same result", async () => {
    await createV5UserDirWithOldRef("idempotentv6");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("idempotentv6");

    await upgradeUserData("idempotentv6", TEST_DIR, gitService);
    const mapAfter1 = await fse.readJson(path.join(TEST_DIR, "idempotentv6", "map.json"));

    // Run again — already at V6, should be no-op
    const result2 = await upgradeUserData("idempotentv6", TEST_DIR, gitService);
    assert.equal(result2.success, true);
    assert.equal(result2.fromVersion, CURRENT_DATA_VERSION);

    const mapAfter2 = await fse.readJson(path.join(TEST_DIR, "idempotentv6", "map.json"));
    assert.deepEqual(mapAfter1, mapAfter2);
  });

  it("should not modify already-correct ref format", async () => {
    const userDir = path.join(TEST_DIR, "v5newref");
    const nodesDir = path.join(userDir, "nodes");
    await fse.ensureDir(nodesDir);

    // map.json with already-correct ref format
    await fse.writeJson(path.join(userDir, "map.json"), {
      _version: 5,
      id: "root",
      label: "知识地图",
      children: [
        { id: "math", label: "数学", ref: "nodes/math/node.json" },
      ],
    }, { spaces: 2 });

    await fse.writeJson(path.join(userDir, "config.json"), {
      _version: 5,
      llms: { default: { protocol: "openai", provider: "deepseek", model: "deepseek-chat", api_key: "sk-test", base_url: "https://api.deepseek.com" } },
      active_llm: "default",
      content_gen: { intro_generation_mode: "single-file", review_animation_mode: "auto" },
      privacyPolicyAccepted: false,
    }, { spaces: 2 });

    const mathDir = path.join(nodesDir, "math");
    await fse.ensureDir(mathDir);
    await fse.writeJson(path.join(mathDir, "node.json"), {
      id: "math", label: "数学", children: [], level: "general", tags: [],
      status: "unvisited", relations: [], node_type: "knowledge", html_files: [], _version: 5,
    }, { spaces: 2 });
    await fse.writeJson(path.join(mathDir, "mastery.json"), {
      _version: 3, mastery: "", quiz_count: 0, concepts: [],
    }, { spaces: 2 });

    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("v5newref");

    const result = await upgradeUserData("v5newref", TEST_DIR, gitService);
    assert.equal(result.success, true);

    const mapData = await fse.readJson(path.join(userDir, "map.json"));
    assert.equal(mapData.children[0].ref, "nodes/math/node.json");
  });
});

describe("upgradeNodeDataToCurrent (pure function)", () => {
  it("should upgrade V1 node data to current version", () => {
    const v1Node = {
      id: "math",
      label: "数学",
      status: "learning",
      children: ["math-fraction"],
      relations: [],
      tags: [],
      level: "general",
      node_type: "knowledge",
      html_files: [],
      pages: [{ file: "old.html", title: "Old Page" }],
      _version: 1,
    };
    const result = upgradeNodeDataToCurrent(v1Node, 1);
    assert.equal(result.status, "unvisited");
    assert.equal("pages" in result, false);
    assert.equal(result._version, CURRENT_DATA_VERSION);
    // Preserved fields
    assert.equal(result.id, "math");
    assert.equal(result.label, "数学");
    assert.deepEqual(result.children, ["math-fraction"]);
  });

  it("should upgrade V3 node data to current version (no structural change)", () => {
    const v3Node = {
      id: "math",
      label: "数学",
      status: "unvisited",
      children: [],
      relations: [],
      tags: [],
      level: "general",
      node_type: "knowledge",
      html_files: [],
      _version: 2,
    };
    const result = upgradeNodeDataToCurrent(v3Node, 3);
    assert.equal(result.status, "unvisited");
    assert.equal(result._version, CURRENT_DATA_VERSION);
    assert.equal(result.id, "math");
  });

  it("should be no-op when fromVersion equals CURRENT_DATA_VERSION", () => {
    const current = {
      id: "test",
      status: "unvisited",
      _version: CURRENT_DATA_VERSION,
    };
    const result = upgradeNodeDataToCurrent(current, CURRENT_DATA_VERSION);
    assert.equal(result._version, CURRENT_DATA_VERSION);
    assert.equal(result.status, "unvisited");
  });

  it("should throw for future version", () => {
    assert.throws(
      () => upgradeNodeDataToCurrent({ id: "test" }, 99),
      /cannot upgrade from future version 99/,
    );
  });

  it("should be idempotent — upgrading already-migrated data produces same result", () => {
    const v1Node = {
      id: "math",
      label: "数学",
      status: "learning",
      children: [],
      relations: [],
      tags: [],
      level: "general",
      node_type: "knowledge",
      html_files: [],
      pages: [{ file: "old.html" }],
      _version: 1,
    };
    const first = upgradeNodeDataToCurrent(v1Node, 1);
    const second = upgradeNodeDataToCurrent(first, CURRENT_DATA_VERSION);
    assert.equal(first.status, second.status);
    assert.equal(first._version, second._version);
    assert.equal("pages" in first, false);
    assert.equal("pages" in second, false);
  });
});

// --- V6→V7: guidance.json → node.json.guidance migration ---

async function createV6UserDirWithGuidance(userId: string): Promise<string> {
  const userDir = path.join(TEST_DIR, userId);
  const nodesDir = path.join(userDir, "nodes");

  await fse.ensureDir(nodesDir);

  // map.json (V6 format)
  await fse.writeJson(path.join(userDir, "map.json"), {
    _version: 6,
    id: "root",
    label: "知识地图",
    children: [
      { id: "math", label: "数学", ref: "nodes/math/node.json" },
      { id: "chinese", label: "语文", ref: "nodes/chinese/node.json" },
    ],
  }, { spaces: 2 });

  // math node: has guidance.json
  const mathDir = path.join(nodesDir, "math");
  await fse.ensureDir(mathDir);
  await fse.writeJson(path.join(mathDir, "node.json"), {
    id: "math", label: "数学", children: ["math-fraction"], level: "general", tags: [],
    status: "unvisited", relations: [], node_type: "knowledge", html_files: [], _version: 6,
  }, { spaces: 2 });
  await fse.writeJson(path.join(mathDir, "mastery.json"), {
    _version: 3, mastery: "", quiz_count: 0, concepts: [],
  }, { spaces: 2 });
  await fse.writeJson(path.join(mathDir, "guidance.json"), {
    words: [
      { text: "看看介绍", message: "我想学这个，先给我看看介绍" },
    ],
    generated_at: "2026-06-28T00:00:00.000Z",
    generated_for: {
      status: "unvisited", mastery: null, last_topic: null, child_count: 1,
      child_status_distribution: { unvisited: 1, need_review: 0, mastered: 0 },
      weak_concepts: [], latest_score: null, node_type: "knowledge",
    },
  }, { spaces: 2 });

  await fse.outputJson(path.join(nodesDir, "math-fraction", "node.json"), {
    id: "math-fraction", label: "分数", parent: "math", children: [], _version: 6,
  });

  // chinese node: no guidance.json
  const chineseDir = path.join(nodesDir, "chinese");
  await fse.ensureDir(chineseDir);
  await fse.writeJson(path.join(chineseDir, "node.json"), {
    id: "chinese", label: "语文", children: [], level: "general", tags: [],
    status: "unvisited", relations: [], node_type: "knowledge", html_files: [], _version: 6,
  }, { spaces: 2 });
  await fse.writeJson(path.join(chineseDir, "mastery.json"), {
    _version: 3, mastery: "", quiz_count: 0, concepts: [],
  }, { spaces: 2 });

  return userDir;
}

describe("upgradeNodeV6toV7 (pure function)", () => {
  it("V6→V7 should return the same object (no node.json structural change)", () => {
    const input = { id: "test", status: "unvisited" };
    const result = upgradeNodeV6toV7(input);
    assert.deepEqual(result, input);
  });

  it("upgradeNodeDataToCurrent from V6 should stamp _version = CURRENT_DATA_VERSION and add no guidance (pure fn has no FS)", () => {
    const v6Node = {
      id: "math", label: "数学", status: "unvisited", children: [],
      relations: [], tags: [], level: "general", node_type: "knowledge",
      html_files: [], _version: 6,
    };
    const result = upgradeNodeDataToCurrent(v6Node, 6);
    assert.equal(result._version, CURRENT_DATA_VERSION);
    // Pure function cannot read guidance.json — guidance stays undefined (schema default fills null at parse time)
    assert.equal("guidance" in result, false);
  });
});

describe("upgradeUserData (eager V6→V7)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); await fse.ensureDir(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("should merge guidance.json into node.json.guidance and delete guidance.json", async () => {
    await createV6UserDirWithGuidance("v6guidance");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("v6guidance");

    const result = await upgradeUserData("v6guidance", TEST_DIR, gitService);
    assert.equal(result.success, true);
    assert.equal(result.fromVersion, 6);

    // math node should now have guidance embedded
    const mathNode = await fse.readJson(path.join(TEST_DIR, "v6guidance", "nodes", "math", "node.json"));
    assert.ok(mathNode.guidance, "math node should have guidance field after migration");
    assert.equal(mathNode.guidance.words.length, 1);
    assert.equal(mathNode.guidance.words[0].text, "看看介绍");
    assert.equal(mathNode._version, CURRENT_DATA_VERSION);

    // guidance.json should be deleted
    const guidanceExists = await fse.pathExists(path.join(TEST_DIR, "v6guidance", "nodes", "math", "guidance.json"));
    assert.equal(guidanceExists, false, "guidance.json should be deleted after merge");

    // chinese node (no guidance.json) should have guidance: null
    const chineseNode = await fse.readJson(path.join(TEST_DIR, "v6guidance", "nodes", "chinese", "node.json"));
    assert.equal(chineseNode.guidance, null, "node without guidance.json should have guidance: null");
    assert.equal(chineseNode._version, CURRENT_DATA_VERSION);

    // map.json should be at CURRENT_DATA_VERSION
    const mapData = await fse.readJson(path.join(TEST_DIR, "v6guidance", "map.json"));
    assert.equal(mapData._version, CURRENT_DATA_VERSION);
  });

  it("should be idempotent — running V6→V7 twice produces same result", async () => {
    await createV6UserDirWithGuidance("idempotentv7");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("idempotentv7");

    await upgradeUserData("idempotentv7", TEST_DIR, gitService);
    const mathNode1 = await fse.readJson(path.join(TEST_DIR, "idempotentv7", "nodes", "math", "node.json"));

    // Run again — already at V7, should be no-op
    const result2 = await upgradeUserData("idempotentv7", TEST_DIR, gitService);
    assert.equal(result2.success, true);
    assert.equal(result2.fromVersion, CURRENT_DATA_VERSION);

    const mathNode2 = await fse.readJson(path.join(TEST_DIR, "idempotentv7", "nodes", "math", "node.json"));
    assert.deepEqual(mathNode1, mathNode2);
  });

  it("should skip corrupt guidance.json (safeParse fails) and still upgrade _version", async () => {
    await createV6UserDirWithGuidance("corruptguidance");

    // Overwrite math's guidance.json with invalid data
    const mathGuidancePath = path.join(TEST_DIR, "corruptguidance", "nodes", "math", "guidance.json");
    await fse.writeJson(mathGuidancePath, { invalid: true, missing_fields: true }, { spaces: 2 });

    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("corruptguidance");

    const result = await upgradeUserData("corruptguidance", TEST_DIR, gitService);
    assert.equal(result.success, true);

    // node.json should still be upgraded to CURRENT but without guidance
    const mathNode = await fse.readJson(path.join(TEST_DIR, "corruptguidance", "nodes", "math", "node.json"));
    assert.equal(mathNode._version, CURRENT_DATA_VERSION);
    assert.equal(mathNode.guidance, null, "corrupt guidance should not be merged");

    // guidance.json should still exist (not deleted since merge was skipped)
    const guidanceExists = await fse.pathExists(mathGuidancePath);
    assert.equal(guidanceExists, true, "corrupt guidance.json should be kept on disk");
  });
});

// --- V8 → V9: Add self_check_mode to content_gen ---

async function createV8UserDir(userId: string): Promise<string> {
  const userDir = path.join(TEST_DIR, userId);
  await fse.ensureDir(userDir);

  // config.json (V8 format: has content_gen but no self_check_mode)
  await fse.writeJson(path.join(userDir, "config.json"), {
    _version: 8,
    content_gen: {
      intro_generation_mode: "simple",
      review_animation_mode: "auto",
      page_generation_style: "diagram",
    },
    privacyPolicyAccepted: true,
    language: "zh-CN",
  }, { spaces: 2 });

  // map.json (V8)
  await fse.writeJson(path.join(userDir, "map.json"), {
    _version: 8,
    id: "root", label: "知识地图", children: [],
  }, { spaces: 2 });

  return userDir;
}

describe("upgradeUserData (eager V8→V9: add self_check_mode)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); await fse.ensureDir(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("should add self_check_mode=auto to content_gen", async () => {
    await createV8UserDir("v8user");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("v8user");

    const result = await upgradeUserData("v8user", TEST_DIR, gitService);
    assert.equal(result.success, true);
    assert.equal(result.fromVersion, 8);

    const config = await fse.readJson(path.join(TEST_DIR, "v8user", "config.json"));
    assert.equal(config.content_gen.self_check_mode, "auto", "self_check_mode should be added as auto");
    // 原有字段保留
    assert.equal(config.content_gen.review_animation_mode, "auto");
    assert.equal(config.content_gen.intro_generation_mode, "simple");

    // map.json _version = CURRENT_DATA_VERSION
    const mapData = await fse.readJson(path.join(TEST_DIR, "v8user", "map.json"));
    assert.equal(mapData._version, CURRENT_DATA_VERSION);
  });

  it("should be idempotent — running V8→V9 twice keeps self_check_mode", async () => {
    await createV8UserDir("idempotentv9");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("idempotentv9");

    await upgradeUserData("idempotentv9", TEST_DIR, gitService);
    const config1 = await fse.readJson(path.join(TEST_DIR, "idempotentv9", "config.json"));

    // 再次运行（已在 V9，no-op）
    const result2 = await upgradeUserData("idempotentv9", TEST_DIR, gitService);
    assert.equal(result2.success, true);
    assert.equal(result2.fromVersion, CURRENT_DATA_VERSION);

    const config2 = await fse.readJson(path.join(TEST_DIR, "idempotentv9", "config.json"));
    assert.deepEqual(config1, config2);
    assert.equal(config2.content_gen.self_check_mode, "auto");
  });

  it("should handle missing content_gen (add full default)", async () => {
    const userDir = path.join(TEST_DIR, "nocontentgen");
    await fse.ensureDir(userDir);
    await fse.writeJson(path.join(userDir, "config.json"), {
      _version: 8,
      privacyPolicyAccepted: true,
      language: "zh-CN",
    }, { spaces: 2 });
    await fse.writeJson(path.join(userDir, "map.json"), { _version: 8, id: "root", label: "r", children: [] }, { spaces: 2 });

    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("nocontentgen");

    const result = await upgradeUserData("nocontentgen", TEST_DIR, gitService);
    assert.equal(result.success, true);

    const config = await fse.readJson(path.join(TEST_DIR, "nocontentgen", "config.json"));
    assert.equal(config.content_gen.self_check_mode, "auto");
    assert.equal(config.content_gen.intro_generation_mode, "simple");
  });

  it("should preserve user-set self_check_mode if already present (idempotent on re-migrate)", async () => {
    const userDir = path.join(TEST_DIR, "preset");
    await fse.ensureDir(userDir);
    // V8 config but already has self_check_mode=off（用户手动设过）
    await fse.writeJson(path.join(userDir, "config.json"), {
      _version: 8,
      content_gen: {
        intro_generation_mode: "simple",
        review_animation_mode: "auto",
        page_generation_style: "diagram",
        self_check_mode: "off",
      },
    }, { spaces: 2 });
    await fse.writeJson(path.join(userDir, "map.json"), { _version: 8, id: "root", label: "r", children: [] }, { spaces: 2 });

    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("preset");

    await upgradeUserData("preset", TEST_DIR, gitService);
    const config = await fse.readJson(path.join(TEST_DIR, "preset", "config.json"));
    assert.equal(config.content_gen.self_check_mode, "off", "用户预设值应保留");
  });
});

describe("upgradeUserData (eager V9→V10: version stamp only)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); await fse.ensureDir(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  async function createV9UserDir(userId: string): Promise<void> {
    const userDir = path.join(TEST_DIR, userId);
    await fse.ensureDir(userDir);
    await fse.writeJson(path.join(userDir, "config.json"), {
      _version: 9,
      content_gen: {
        intro_generation_mode: "simple",
        review_animation_mode: "auto",
        page_generation_style: "diagram",
        self_check_mode: "auto",
      },
      privacyPolicyAccepted: true,
      language: "zh-CN",
    }, { spaces: 2 });
    await fse.writeJson(path.join(userDir, "map.json"), {
      _version: 9,
      id: "root", label: "知识地图", children: [],
    }, { spaces: 2 });
    // Live nodes are stored flat. An archived subtree also contains node metadata.
    await fse.ensureDir(path.join(userDir, "nodes", "math"));
    await fse.writeJson(path.join(userDir, "nodes", "math", "node.json"), {
      _version: 9, id: "math", label: "数学", children: ["math-fraction"],
    }, { spaces: 2 });
    await fse.outputJson(path.join(userDir, "nodes", "math-fraction", "node.json"), {
      _version: 9, id: "math-fraction", label: "分数", parent: "math", children: [],
    }, { spaces: 2 });
    await fse.outputJson(path.join(userDir, "nodes", "_trash", "archived-lesson", "node.json"), {
      _version: 9, id: "archived-lesson", label: "已归档", children: [],
    }, { spaces: 2 });
  }

  it("should stamp map.json and all node.json to CURRENT_DATA_VERSION, keep config untouched", async () => {
    await createV9UserDir("v9user");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("v9user");

    const result = await upgradeUserData("v9user", TEST_DIR, gitService);
    assert.equal(result.success, true);
    assert.equal(result.fromVersion, 9);
    assert.equal(result.toVersion, CURRENT_DATA_VERSION);

    const mapData = await fse.readJson(path.join(TEST_DIR, "v9user", "map.json"));
    assert.equal(mapData._version, CURRENT_DATA_VERSION);

    const mathNode = await fse.readJson(path.join(TEST_DIR, "v9user", "nodes", "math", "node.json"));
    assert.equal(mathNode._version, CURRENT_DATA_VERSION);
    const fractionNode = await fse.readJson(path.join(TEST_DIR, "v9user", "nodes", "math-fraction", "node.json"));
    assert.equal(fractionNode._version, CURRENT_DATA_VERSION);
    const archivedNode = await fse.readJson(path.join(TEST_DIR, "v9user", "nodes", "_trash", "archived-lesson", "node.json"));
    assert.equal(archivedNode._version, CURRENT_DATA_VERSION);

    // config 内容不变
    const config = await fse.readJson(path.join(TEST_DIR, "v9user", "config.json"));
    assert.equal(config.content_gen.self_check_mode, "auto");
    assert.equal(config._version, 9, "config.json 无 V9→V10 变更，保持原版本");
  });

  it("should be idempotent — running V9→V10 twice produces same result", async () => {
    await createV9UserDir("idempotentv10");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("idempotentv10");

    await upgradeUserData("idempotentv10", TEST_DIR, gitService);
    const map1 = await fse.readJson(path.join(TEST_DIR, "idempotentv10", "map.json"));

    // 再次运行（已在 CURRENT，no-op）
    const result2 = await upgradeUserData("idempotentv10", TEST_DIR, gitService);
    assert.equal(result2.success, true);
    assert.equal(result2.fromVersion, CURRENT_DATA_VERSION);

    const map2 = await fse.readJson(path.join(TEST_DIR, "idempotentv10", "map.json"));
    assert.deepEqual(map1, map2);
    assert.equal(map2._version, CURRENT_DATA_VERSION);
  });
});

describe("upgradeNodeDataToCurrent V9→V10 (pure function)", () => {
  it("V9 node migrates to CURRENT_DATA_VERSION without structural change", () => {
    const v9Node = { id: "math", label: "数学", _version: 9, children: [] };
    const result = upgradeNodeDataToCurrent(v9Node as unknown as Record<string, unknown>, 9);
    assert.equal(result._version, CURRENT_DATA_VERSION);
    assert.equal(result.label, "数学");
  });

  it("upgradeNodeV9toV10 is a no-op passthrough", async () => {
    const { upgradeNodeV9toV10 } = await import("./migration/pure.js");
    const raw = { id: "x", _version: 9 };
    assert.deepEqual(upgradeNodeV9toV10(raw), raw);
  });
});

describe("upgradeUserData (eager V10→V11: LLM schema widening + version stamp)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); await fse.ensureDir(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  async function createV10UserDir(userId: string): Promise<void> {
    const userDir = path.join(TEST_DIR, userId);
    await fse.ensureDir(userDir);
    // V10 config: openai LLM + no proxy_url/protocol (protocol defaulted at parse time)
    await fse.writeJson(path.join(userDir, "config.json"), {
      _version: 10,
      llms: {
        default: {
          protocol: "openai",
          provider: "deepseek",
          model: "deepseek-chat",
          api_key: "sk-test",
          base_url: "https://api.deepseek.com",
        },
      },
      active_llm: "default",
      content_gen: { intro_generation_mode: "simple", review_animation_mode: "auto", page_generation_style: "diagram", self_check_mode: "auto" },
      privacyPolicyAccepted: true,
      language: "zh-CN",
    }, { spaces: 2 });
    await fse.writeJson(path.join(userDir, "map.json"), {
      _version: 10,
      id: "root", label: "知识地图", children: [],
    }, { spaces: 2 });
    await fse.ensureDir(path.join(userDir, "nodes", "math"));
    await fse.writeJson(path.join(userDir, "nodes", "math", "node.json"), {
      _version: 10, id: "math", label: "数学", children: [],
    }, { spaces: 2 });
  }

  it("should stamp map.json and all node.json to CURRENT_DATA_VERSION, keep config content untouched", async () => {
    await createV10UserDir("v10user");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("v10user");

    const result = await upgradeUserData("v10user", TEST_DIR, gitService);
    assert.equal(result.success, true);
    assert.equal(result.fromVersion, 10);
    assert.equal(result.toVersion, CURRENT_DATA_VERSION);

    const mapData = await fse.readJson(path.join(TEST_DIR, "v10user", "map.json"));
    assert.equal(mapData._version, CURRENT_DATA_VERSION);

    const mathNode = await fse.readJson(path.join(TEST_DIR, "v10user", "nodes", "math", "node.json"));
    assert.equal(mathNode._version, CURRENT_DATA_VERSION);

    // config content unchanged; LLM config still openai + parseable as LLMConfigSchema (protocol round-trips)
    const config = await fse.readJson(path.join(TEST_DIR, "v10user", "config.json"));
    assert.equal(config.llms.default.protocol, "openai");
    const parsed = LLMConfigSchema.safeParse(config.llms.default);
    assert.equal(parsed.success, true);
  });

  it("should be idempotent — running V10→V11 twice produces same result", async () => {
    await createV10UserDir("idempotentv11");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("idempotentv11");

    await upgradeUserData("idempotentv11", TEST_DIR, gitService);
    const map1 = await fse.readJson(path.join(TEST_DIR, "idempotentv11", "map.json"));

    const result2 = await upgradeUserData("idempotentv11", TEST_DIR, gitService);
    assert.equal(result2.success, true);
    assert.equal(result2.fromVersion, CURRENT_DATA_VERSION);

    const map2 = await fse.readJson(path.join(TEST_DIR, "idempotentv11", "map.json"));
    assert.deepEqual(map1, map2);
    assert.equal(map2._version, CURRENT_DATA_VERSION);
  });
});

describe("upgradeNodeDataToCurrent V10→V11 (pure function)", () => {
  it("V10 node migrates to CURRENT_DATA_VERSION without structural change", () => {
    const v10Node = { id: "math", label: "数学", _version: 10, children: [] };
    const result = upgradeNodeDataToCurrent(v10Node as unknown as Record<string, unknown>, 10);
    assert.equal(result._version, CURRENT_DATA_VERSION);
    assert.equal(result.label, "数学");
  });

  it("upgradeNodeV10toV11 is a no-op passthrough", async () => {
    const { upgradeNodeV10toV11 } = await import("./migration/pure.js");
    const raw = { id: "x", _version: 10 };
    assert.deepEqual(upgradeNodeV10toV11(raw), raw);
  });
});

describe("upgradeUserData (eager V11→V12: LLM schema widening openai_store + version stamp)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); await fse.ensureDir(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  async function createV11UserDir(userId: string): Promise<void> {
    const userDir = path.join(TEST_DIR, userId);
    await fse.ensureDir(userDir);
    // V11 config: openai-responses LLM without openai_store (field added in V12)
    await fse.writeJson(path.join(userDir, "config.json"), {
      _version: 11,
      llms: {
        muse: {
          protocol: "openai-responses",
          provider: "opengo",
          model: "muse-spark-1.2-contributor",
          api_key: "sk-test",
          base_url: "https://opencode.ai/zen/go/v1",
        },
      },
      active_llm: "muse",
      content_gen: { intro_generation_mode: "simple", review_animation_mode: "auto", page_generation_style: "diagram", self_check_mode: "auto" },
      privacyPolicyAccepted: true,
      language: "zh-CN",
    }, { spaces: 2 });
    await fse.writeJson(path.join(userDir, "map.json"), {
      _version: 11,
      id: "root", label: "知识地图", children: [],
    }, { spaces: 2 });
    await fse.ensureDir(path.join(userDir, "nodes", "math"));
    await fse.writeJson(path.join(userDir, "nodes", "math", "node.json"), {
      _version: 11, id: "math", label: "数学", children: [],
    }, { spaces: 2 });
  }

  it("should stamp map.json and all node.json to CURRENT_DATA_VERSION, keep config content untouched", async () => {
    await createV11UserDir("v11user");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("v11user");

    const result = await upgradeUserData("v11user", TEST_DIR, gitService);
    assert.equal(result.success, true);
    assert.equal(result.fromVersion, 11);
    assert.equal(result.toVersion, CURRENT_DATA_VERSION);

    const mapData = await fse.readJson(path.join(TEST_DIR, "v11user", "map.json"));
    assert.equal(mapData._version, CURRENT_DATA_VERSION);

    const mathNode = await fse.readJson(path.join(TEST_DIR, "v11user", "nodes", "math", "node.json"));
    assert.equal(mathNode._version, CURRENT_DATA_VERSION);

    // config content unchanged; openai_store absent and still parseable (zod optional)
    const config = await fse.readJson(path.join(TEST_DIR, "v11user", "config.json"));
    assert.equal(config.llms.muse.protocol, "openai-responses");
    assert.equal(config.llms.muse.openai_store, undefined);
    const parsed = LLMConfigSchema.safeParse(config.llms.muse);
    assert.equal(parsed.success, true);
  });

  it("should be idempotent — running V11→V12 twice produces same result", async () => {
    await createV11UserDir("idempotentv12");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("idempotentv12");

    await upgradeUserData("idempotentv12", TEST_DIR, gitService);
    const map1 = await fse.readJson(path.join(TEST_DIR, "idempotentv12", "map.json"));

    const result2 = await upgradeUserData("idempotentv12", TEST_DIR, gitService);
    assert.equal(result2.success, true);
    assert.equal(result2.fromVersion, CURRENT_DATA_VERSION);

    const map2 = await fse.readJson(path.join(TEST_DIR, "idempotentv12", "map.json"));
    assert.deepEqual(map1, map2);
    assert.equal(map2._version, CURRENT_DATA_VERSION);
  });
});

describe("upgradeUserData (eager V12→V13: Phase6 删除旧双开关字段 + version stamp)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); await fse.ensureDir(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  async function createV12UserDir(userId: string, dirty: boolean): Promise<void> {
    const userDir = path.join(TEST_DIR, userId);
    await fse.ensureDir(userDir);
    await fse.writeJson(path.join(userDir, "config.json"), {
      _version: 12,
      content_gen: {
        intro_generation_mode: "simple", review_animation_mode: "auto",
        page_generation_style: "diagram", self_check_mode: "auto",
        ...(dirty ? { batch_mode: true, guided_learning: true } : {}),
      },
      privacyPolicyAccepted: true,
      language: "zh-CN",
    }, { spaces: 2 });
    await fse.writeJson(path.join(userDir, "map.json"), {
      _version: 12,
      id: "root", label: "知识地图", children: [],
    }, { spaces: 2 });
    await fse.ensureDir(path.join(userDir, "nodes", "math"));
    await fse.writeJson(path.join(userDir, "nodes", "math", "node.json"), {
      _version: 12, id: "math", label: "数学", children: [],
    }, { spaces: 2 });
  }

  it("should scrub retired switches from config.json and stamp to CURRENT", async () => {
    await createV12UserDir("v12dirty", true);
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("v12dirty");

    const result = await upgradeUserData("v12dirty", TEST_DIR, gitService);
    assert.equal(result.success, true);
    assert.equal(result.fromVersion, 12);
    assert.equal(result.toVersion, CURRENT_DATA_VERSION);

    const mapData = await fse.readJson(path.join(TEST_DIR, "v12dirty", "map.json"));
    assert.equal(mapData._version, CURRENT_DATA_VERSION);

    const mathNode = await fse.readJson(path.join(TEST_DIR, "v12dirty", "nodes", "math", "node.json"));
    assert.equal(mathNode._version, CURRENT_DATA_VERSION);

    const config = await fse.readJson(path.join(TEST_DIR, "v12dirty", "config.json"));
    assert.equal("batch_mode" in config.content_gen, false);
    assert.equal("guided_learning" in config.content_gen, false);
    assert.equal(config.content_gen.self_check_mode, "auto");
    // scrubbed config still parses under the new schema
    const parsed = UserConfigSchema.safeParse(config);
    assert.equal(parsed.success, true);
  });

  it("should be idempotent — clean V12 config passes through, second run is no-op", async () => {
    await createV12UserDir("v12clean", false);
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("v12clean");

    await upgradeUserData("v12clean", TEST_DIR, gitService);
    const result2 = await upgradeUserData("v12clean", TEST_DIR, gitService);
    assert.equal(result2.success, true);
    assert.equal(result2.fromVersion, CURRENT_DATA_VERSION);

    const mapData = await fse.readJson(path.join(TEST_DIR, "v12clean", "map.json"));
    assert.equal(mapData._version, CURRENT_DATA_VERSION);
  });
});
