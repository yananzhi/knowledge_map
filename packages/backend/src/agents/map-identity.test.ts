import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "../services/map-service.js";
import {
  createTwoMapsV1,
  FIXTURE_MAP_A,
  FIXTURE_MAP_B,
} from "../test-cases/_fixtures/multi-map/fixtures.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";
import { buildAgentContext, buildSystemPrompt, refreshAgentContext } from "./context.js";

/**
 * BUG: 多地图下 Agent 不知道自己在哪张地图里。
 *
 * 复现场景（2026-12-10 线上实例）：用户在「量子力学」空地图里说
 * 「建在量子力学里面的知识地图里面」，Agent 的系统提示词里没有任何
 * 当前地图身份（buildAgentContext 只拼 selected_node/active_page/
 * map_summary，而空地图连 map_summary 段都会被省略），于是它搜了一圈
 * 发现当前图是空的，误判为「当前图不是量子力学」，用 ask_user 让用户
 * 「切换到量子力学后告诉我已切换」——但用户本来就在量子力学里，
 * 下一轮提示词依然没有地图身份，死循环。
 *
 * 期望：V1 布局下 AgentContext 携带 map_info（清单 name + mapId +
 * 是否空图），系统提示词首行即声明当前地图，空图明确标注，
 * Agent 不再要求用户做无意义的切换。
 */
const TEST_DIR = path.join(process.cwd(), "data-test-map-identity");

describe("map-identity: AgentContext 携带当前地图身份", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("V1: buildAgentContext 解析出当前地图的清单身份（A 图）", async () => {
    await createTwoMapsV1(TEST_DIR);
    const space = resolveDataSpace(resolveLayout(TEST_DIR), "default");
    const ctx = await buildAgentContext(FIXTURE_MAP_A, space.mapsDir);
    assert.ok(ctx.map_info, "V1 下 map_info 不应为空");
    assert.equal(ctx.map_info!.id, FIXTURE_MAP_A);
    assert.equal(ctx.map_info!.name, "数学");
    assert.equal(ctx.map_info!.isEmpty, false);
  });

  it("V1: B 图解析出自己的身份（与 A 图区分）", async () => {
    await createTwoMapsV1(TEST_DIR);
    const space = resolveDataSpace(resolveLayout(TEST_DIR), "default");
    const ctx = await buildAgentContext(FIXTURE_MAP_B, space.mapsDir);
    assert.ok(ctx.map_info, "V1 下 map_info 不应为空");
    assert.equal(ctx.map_info!.id, FIXTURE_MAP_B);
    assert.equal(ctx.map_info!.name, "函数专题");
  });

  it("V1 空图：isEmpty 为 true（量子力学线上复刻：有清单条目但无节点）", async () => {
    await createTwoMapsV1(TEST_DIR);
    const space = resolveDataSpace(resolveLayout(TEST_DIR), "default");
    // 把 B 图掏空：清单条目保留，map.json 无 children（= 线上量子力学图的状态）。
    const mapPath = path.join(space.mapDirOf(FIXTURE_MAP_B), "map.json");
    const mapJson = (await fse.readJson(mapPath)) as Record<string, unknown>;
    mapJson.children = [];
    await fse.writeJson(mapPath, mapJson, { spaces: 2 });
    const ctx = await buildAgentContext(FIXTURE_MAP_B, space.mapsDir);
    assert.ok(ctx.map_info, "空图也要有 map_info（否则 Agent 完全看不见这张图）");
    assert.equal(ctx.map_info!.name, "函数专题");
    assert.equal(ctx.map_info!.isEmpty, true);
  });

  it("系统提示词首行声明当前地图，空图明确标注", async () => {
    await createTwoMapsV1(TEST_DIR);
    const space = resolveDataSpace(resolveLayout(TEST_DIR), "default");
    const ctx = await buildAgentContext(FIXTURE_MAP_A, space.mapsDir);
    const prompt = buildSystemPrompt(ctx);
    assert.ok(
      prompt.includes("**当前知识地图**：数学"),
      `提示词应声明当前地图，实际上下文段：${JSON.stringify(prompt.split("## 当前上下文")[1]?.slice(0, 300))}`,
    );

    // 空图：必须出现空图说明，否则 Agent 会误判「不在目标图里」去搜不存在的节点。
    const mapPath = path.join(space.mapDirOf(FIXTURE_MAP_B), "map.json");
    const mapJson = (await fse.readJson(mapPath)) as Record<string, unknown>;
    mapJson.children = [];
    await fse.writeJson(mapPath, mapJson, { spaces: 2 });
    const emptyCtx = await buildAgentContext(FIXTURE_MAP_B, space.mapsDir);
    const emptyPrompt = buildSystemPrompt(emptyCtx);
    assert.ok(emptyPrompt.includes("**当前知识地图**：函数专题"), "空图也要声明地图名");
    assert.ok(emptyPrompt.includes("空地图"), "空图必须明确标注为空，避免 Agent 误判");
  });

  it("V0 单图：map_info 为 null，提示词与旧字节一致（零回归）", async () => {
    const mapService = new MapService(TEST_DIR);
    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);
    const ctx = await buildAgentContext("user1", TEST_DIR);
    assert.equal(ctx.map_info, null);
    const prompt = buildSystemPrompt(ctx);
    assert.ok(!prompt.includes("**当前知识地图**"), "V0 不应新增提示词段落");
  });

  it("refreshAgentContext 保留 map_info（turn 内地图不变）", async () => {
    await createTwoMapsV1(TEST_DIR);
    const space = resolveDataSpace(resolveLayout(TEST_DIR), "default");
    const ctx = await buildAgentContext(FIXTURE_MAP_A, space.mapsDir);
    const refreshed = await refreshAgentContext(ctx, FIXTURE_MAP_A, space.mapsDir, "create_node", [], new Set(["create_node"]));
    assert.deepEqual(refreshed.map_info, ctx.map_info);
  });

  it("refreshAgentContext 在空图建首节点后翻转 isEmpty（防提示词自相矛盾）", async () => {
    await createTwoMapsV1(TEST_DIR);
    const space = resolveDataSpace(resolveLayout(TEST_DIR), "default");
    const mapPath = path.join(space.mapDirOf(FIXTURE_MAP_B), "map.json");
    const mapJson = (await fse.readJson(mapPath)) as Record<string, unknown>;
    mapJson.children = [];
    await fse.writeJson(mapPath, mapJson, { spaces: 2 });
    const ctx = await buildAgentContext(FIXTURE_MAP_B, space.mapsDir);
    assert.equal(ctx.map_info!.isEmpty, true);
    // 本 turn 建了首个节点 → 脏刷新后 isEmpty 必须跟随翻转。
    const mapService = new MapService(space.mapsDir);
    await mapService.addNode(FIXTURE_MAP_B, "root", {
      id: "relativity",
      label: "相对论",
      parent: "root",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
      pages: [],
    });
    const refreshed = await refreshAgentContext(ctx, FIXTURE_MAP_B, space.mapsDir, "create_node", ["relativity"], new Set(["create_node"]));
    assert.equal(refreshed.map_info!.isEmpty, false);
    assert.equal(refreshed.map_info!.name, "函数专题");
  });

  it("容错：清单缺失/损坏时 map_info 为 null 且不抛错", async () => {
    await createTwoMapsV1(TEST_DIR);
    const space = resolveDataSpace(resolveLayout(TEST_DIR), "default");
    await fse.writeFile(space.catalogPath, "{ broken json");
    const ctx = await buildAgentContext(FIXTURE_MAP_A, space.mapsDir);
    assert.equal(ctx.map_info, null);
  });
});
