import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../../../_test-utils.js";
import { MapService } from "../../map-service.js";
import { LearningPlanService } from "../../learning-plan-service.js";
import { LearningConceptEntrySchema } from "@knowledge-world/shared";
import { runP1Probe, P1_PROBE_ID } from "./p1-plan-links.js";

const TEST_DIR = path.join(process.cwd(), "data-test-selfcheck-p1");
const DATA_DIR = path.join(TEST_DIR, "data");
const USER_ID = "default";
const NOW = "2026-09-05T12:00:00.000Z";

describe("P1 学习计划引用探针", () => {
  beforeEach(async () => {
    await fse.ensureDir(path.join(DATA_DIR, USER_ID));
    const map = new MapService(DATA_DIR);
    await map.initUser(USER_ID, [{ id: "math", label: "数学" }]);
    // 有效节点：自带页
    await map.addNode(USER_ID, "math", { id: "math-ok", label: "有效概念" });
    await fse.writeFile(
      path.join(DATA_DIR, USER_ID, "nodes", "math-ok", "ok.html"),
      "<h1>ok</h1>",
      "utf-8",
    );
    // 无页节点：存在但打不开
    await map.addNode(USER_ID, "math", { id: "math-nopage", label: "无页概念" });
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  async function makePlanWith(conceptNodeId: string | undefined, concept = "有效概念") {
    const service = new LearningPlanService(new MapService(DATA_DIR), {
      nowFn: () => NOW,
      idGen: () => `plan-${Date.now().toString(36)}`,
    });
    return service.createPlan(USER_ID, {
      goal: "学习测试",
      goal_concept: "测试",
      // 精确构造固定引用：不查图补全前置
      resolvePrerequisitesFromGraph: false,
      overview: { purpose: "测试", status: "pending" },
      prerequisites: [],
      concepts: [
        LearningConceptEntrySchema.parse({
          id: "c-1",
          parent_id: null,
          concept,
          ...(conceptNodeId === undefined ? {} : { node_id: conceptNodeId }),
          tasks: [],
        }),
      ],
      applications: [],
    });
  }

  it("有效引用不报", async () => {
    await makePlanWith("math-ok");
    const findings = await runP1Probe({ dataDir: DATA_DIR, userId: USER_ID });
    assert.equal(findings.length, 0);
  });

  it("指向已消失节点的悬空引用被报出", async () => {
    await makePlanWith("math-gone", "消失概念");
    const findings = await runP1Probe({ dataDir: DATA_DIR, userId: USER_ID });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].checkId, P1_PROBE_ID);
    assert.ok(findings[0].detail.includes("math-gone"));
    assert.ok((findings[0].fix?.manualGuide ?? "").length >= 10);
  });

  it("指向无页节点的引用被报出（点了打不开）", async () => {
    await makePlanWith("math-nopage", "无页概念");
    const findings = await runP1Probe({ dataDir: DATA_DIR, userId: USER_ID });
    assert.equal(findings.length, 1);
    assert.ok(findings[0].detail.includes("math-nopage"));
  });

  it("无计划文件时不抛错、不报", async () => {
    await fse.remove(path.join(DATA_DIR, USER_ID, "learning-plan.json"));
    const findings = await runP1Probe({ dataDir: DATA_DIR, userId: USER_ID });
    assert.equal(findings.length, 0);
  });
});
