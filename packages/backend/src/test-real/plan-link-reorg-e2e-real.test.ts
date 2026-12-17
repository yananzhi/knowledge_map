/**
 * 学习计划链接 E2E（LLM 路径）：真实模型语义整理节点，计划引用是否跟随。
 *
 * 场景（全部用真 LLM 走完整 Agent 流程，不是调服务函数）：
 *  1. 准备一张小地图：数学下有「分数」「几何」「代数」三个带页节点；
 *  2. 建一份学习计划，三个概念分别直链这三个节点；
 *  3. 让 LLM 整理节点：「把分数移到几何下，删除代数叶子节点」；
 *  4. 断言终态：分数已搬家且计划链不断、代数已删且计划链被清、P1 探针零发现。
 *
 * 运行方式（live 验证，不录制——断言的是文件终态而非 transcript，不走回放）：
 *   TEST_REAL_MODE=force-real npm run test:real -- plan-link-reorg-e2e
 * 其他模式下 skip（CI 0-token）。真模型用 test-config.json 的 real_llm
 *（dev 环境 open code go 的 muse-spark-1.3-contributor，经 18889 代理）。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "../services/map-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { LearningConceptEntrySchema } from "@knowledge-world/shared";
import { runP1Probe } from "../services/selfcheck/probes/p1-plan-links.js";
import { TestContext } from "../agents/test-context.js";
import { executeAgentFlow } from "../agents/agent-flow.js";
import { loadTestConfig, resolveActiveRealLLM } from "../test-cases/_runner/test-config.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";

const TEST_DIR = path.join(process.cwd(), "data-test-plan-link-reorg-e2e");
const DATA_DIR = path.join(TEST_DIR, "data");
const USER_ID = "e2e-reorg-user";
const NOW = "2026-10-08T00:00:00.000Z";

// seed 风格的节点 id（小写字母+连字符，符合 node-id 约束）
const MATH = "e2e-math";
const FRACTION = "e2e-fraction";
const GEOMETRY = "e2e-geometry";
const ALGEBRA = "e2e-algebra";

async function writePage(nodeId: string, filename: string): Promise<void> {
  await fse.writeFile(path.join(DATA_DIR, USER_ID, "nodes", nodeId, filename), "<h1>e2e</h1>", "utf-8");
}

describe("plan-link-reorg E2E（真 LLM 整理节点 → 计划链接跟随）", () => {
  it("移动不断链、删除清链、P1 零发现", { timeout: 600000 }, async () => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    if (realMode !== "force-real" && realMode !== "force-real-and-record") {
      throw new SkipCaseError("plan-link-reorg-e2e (live verification, force-real only)");
    }

    // ---- 1. 搭地图（带页节点，链有效） ----
    await fse.remove(TEST_DIR);
    await fse.ensureDir(path.join(DATA_DIR, USER_ID));
    const ctx = new TestContext(DATA_DIR);
    await ctx.initUser(USER_ID, [{ id: MATH, label: "数学" }]);
    const map = new MapService(DATA_DIR);
    await map.addNode(USER_ID, MATH, { id: FRACTION, label: "分数" });
    await map.addNode(USER_ID, MATH, { id: GEOMETRY, label: "几何" });
    await map.addNode(USER_ID, MATH, { id: ALGEBRA, label: "代数" });
    await writePage(FRACTION, "fraction.html");
    await writePage(GEOMETRY, "geometry.html");
    await writePage(ALGEBRA, "algebra.html");

    // ---- 2. 建计划（三链齐全） ----
    const plans = new LearningPlanService(map, { nowFn: () => NOW });
    const plan = await plans.createPlan(USER_ID, {
      goal: "学习数学基础",
      goal_concept: "数学基础",
      resolvePrerequisitesFromGraph: false,
      overview: { purpose: "E2E 验证", status: "pending" },
      prerequisites: [],
      concepts: [
        LearningConceptEntrySchema.parse({
          id: "c-fraction", parent_id: null, concept: "分数", node_id: FRACTION, tasks: [],
        }),
        LearningConceptEntrySchema.parse({
          id: "c-geometry", parent_id: null, concept: "几何", node_id: GEOMETRY, tasks: [],
        }),
        LearningConceptEntrySchema.parse({
          id: "c-algebra", parent_id: null, concept: "代数", node_id: ALGEBRA, tasks: [],
        }),
      ],
      applications: [],
    });

    // ---- 3. 真模型配置写盘并激活（镜像 runCase 的 real 分支） ----
    const testConfig = await loadTestConfig();
    const active = resolveActiveRealLLM(testConfig);
    const realLlm = active.model ?? (testConfig?.real_llm as Record<string, unknown>);
    assert.ok(realLlm && typeof realLlm === "object", "缺真实 LLM 配置：test-config.json 的 real_llm");
    const { ConfigService } = await import("../services/config-service.js");
    const configService = new ConfigService(DATA_DIR);
    await configService.addLLMConfig(USER_ID, "real-llm", {
      protocol: (realLlm as { protocol?: string }).protocol ?? "openai-responses",
      provider: (realLlm as { provider?: string }).provider ?? "open code go",
      model: (realLlm as { model?: string }).model ?? "muse-spark-1.3-contributor",
      api_key: (realLlm as { api_key?: string }).api_key ?? "",
      base_url: (realLlm as { base_url?: string }).base_url ?? "",
      max_tokens: (realLlm as { max_tokens?: number }).max_tokens ?? 30000,
      proxy_url: (realLlm as { proxy_url?: string }).proxy_url,
      openai_store: (realLlm as { openai_store?: boolean }).openai_store ?? false,
    } as never);
    await configService.setActiveLLM(USER_ID, "real-llm");

    // 会话（对齐生产：turn 开始前先有 session）
    const index = await ctx.chatService.readIndex(USER_ID);
    if (!index.active_session_id) await ctx.chatService.createSession(USER_ID);

    // ---- 4. 真 LLM 整理节点 ----
    const generator = executeAgentFlow({
      userId: USER_ID,
      userMessage: "请帮我整理一下数学节点：把「分数」节点移动到「几何」节点下面，然后把「代数」这个叶子节点删除。做完告诉我结果。",
      selectedNodeId: null,
      dataDir: DATA_DIR,
      llmConfig: realLlm as Record<string, unknown>,
      skillBatch: true,
    });
    const seenTools = new Set<string>();
    for await (const event of generator) {
      const text = JSON.stringify(event);
      for (const tool of ["move_node", "delete_node", "search_nodes", "get_node"]) {
        if (text.includes(`"${tool}"`)) seenTools.add(tool);
      }
    }

    // ---- 5. 断言终态 ----
    // 5a. 地图：分数已搬家，代数已删
    const full = await map.readFullMap(USER_ID);
    assert.equal(full.nodes[FRACTION].parent, GEOMETRY, "分数应已移到几何下");
    assert.equal(full.nodes[ALGEBRA], undefined, "代数应已被删除");
    assert.ok(
      seenTools.has("move_node") && seenTools.has("delete_node"),
      `LLM 应实际调用 move_node + delete_node，实际看到: ${[...seenTools].join(",")}`,
    );

    // 5b. 计划落盘：分数链保留、代数链被清、几何链不受影响
    const raw = await plans.getPlan(USER_ID, plan.id);
    assert.ok(raw, "计划应还在");
    assert.equal(raw!.concepts.find((c) => c.id === "c-fraction")!.node_id, FRACTION);
    assert.equal(raw!.concepts.find((c) => c.id === "c-algebra")!.node_id, undefined);
    assert.equal(raw!.concepts.find((c) => c.id === "c-geometry")!.node_id, GEOMETRY);

    // 5c. 读时解析一致 + P1 自检零发现（没有悬空/无页引用残留）
    const resolved = await plans.resolvePlanLinks(USER_ID, raw!);
    assert.equal(resolved.concepts.find((c) => c.id === "c-fraction")!.node_id, FRACTION);
    assert.equal(resolved.concepts.find((c) => c.id === "c-algebra")!.node_id, undefined);
    const findings = await runP1Probe({ dataDir: DATA_DIR, userId: USER_ID });
    assert.deepEqual(
      findings.map((f) => f.evidence?.nodeId),
      [],
      `P1 应零发现，实际: ${JSON.stringify(findings.map((f) => f.title))}`,
    );

    await removeDirWithRetry(TEST_DIR);
  });
});
