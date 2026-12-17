import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import AdmZip from "adm-zip";
import { MapService } from "./map-service.js";
import { ShareService, PLAN_EXPORT_DOWNGRADE_NOTE } from "./share-service.js";
import { LearningPlanService } from "./learning-plan-service.js";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { randomUUID } from "node:crypto";
import { CURRENT_FORMAT_VERSION } from "./share-migrators.js";
import type { LearningPlan } from "@knowledge-world/shared";

/**
 * 计划导出服务正交用例 S09–S20（子任务 2）。
 *
 * 全部用进程内临时目录（前后清理），时钟与编号注入 ⇒ 可重复。
 * 用例矩阵见 plan/tmp/2026-09-25-export-backend-orthogonal.md §3.2。
 */

const TEST_DIR = path.join(process.cwd(), "data-test-share-plan-export");
const USER = "user1";
const NOW = "2026-09-25T00:00:00.000Z";

let mapService: MapService;
let planService: LearningPlanService;
let shareService: ShareService;

beforeEach(async () => {
  await removeDirWithRetry(TEST_DIR);
  mapService = new MapService(TEST_DIR);
  await mapService.initUser(USER, [{ id: "math", label: "数学" }]);
  let seq = 0;
  planService = new LearningPlanService(new MapService(TEST_DIR), {
    nowFn: () => NOW,
    idGen: () => `plan-${++seq}`,
  });
  shareService = new ShareService(new MapService(TEST_DIR), { nowFn: () => NOW });
});

afterEach(async () => {
  await removeDirWithRetry(TEST_DIR);
});

/** 建一个带页面的知识节点 */
async function addPage(id: string, label: string): Promise<void> {
  await mapService.addNode(USER, "math", {
    id, label, parent: "math", children: [], status: "unvisited",
    relations: [], tags: [], html_files: [], node_type: "knowledge", level: "general",
  });
  await mapService.addHtmlFile(USER, id, `${id}.html`, `<h1>${label}</h1>`);
}

/** 建一个只有结构、没有 HTML 的节点 */
async function addStructureOnly(id: string, label: string): Promise<void> {
  await mapService.addNode(USER, "math", {
    id, label, parent: "math", children: [], status: "unvisited",
    relations: [], tags: [], html_files: [], node_type: "knowledge", level: "general",
  });
}

interface PlanSpec {
  prerequisites?: Array<{ id: string; node_id?: string }>;
  concepts?: Array<{ id: string; node_id?: string; tasks?: Array<{ task_type: "intro"; node_id?: string }> }>;
  applications?: Array<{ id: string; node_id?: string }>;
  extensions?: Array<{ id: string; node_id?: string }>;
}

/** 经 createPlan 落盘一个计划；返回 id */
async function seedPlan(spec: PlanSpec): Promise<string> {
  const plan = await planService.createPlan(USER, {
    goal: "学习勾股定理",
    goal_concept: "勾股定理",
    overview: { purpose: "测量", status: "pending" },
    prerequisites: (spec.prerequisites ?? []).map((p) => ({
      id: p.id, concept: p.id, ref: null, probe_type: "chat" as const, status: "pending" as const,
      ...(p.node_id !== undefined ? { node_id: p.node_id } : {}),
    })),
    concepts: (spec.concepts ?? []).map((c) => ({
      id: c.id, parent_id: null, concept: c.id, mastery: "unknown" as const,
      is_prerequisite: false, depends_on: [], status: "pending" as const,
      ...(c.node_id !== undefined ? { node_id: c.node_id } : {}),
      tasks: (c.tasks ?? []).map((t) => ({
        task_type: t.task_type, target_concept: c.id, status: "pending" as const,
        ...(t.node_id !== undefined ? { node_id: t.node_id } : {}),
      })),
    })),
    applications: (spec.applications ?? []).map((a) => ({
      id: a.id, title: a.id, involves: [], status: "pending" as const,
      ...(a.node_id !== undefined ? { node_id: a.node_id } : {}),
    })),
    extensions: (spec.extensions ?? []).map((e) => ({
      id: e.id, title: e.id, kind: "variant" as const, relates_to: [], outside: [], why: "why",
      status: "pending" as const,
      ...(e.node_id !== undefined ? { node_id: e.node_id } : {}),
    })),
  });
  return plan.id;
}

function readManifest(buffer: Buffer): Record<string, unknown> {
  const zip = new AdmZip(buffer);
  return JSON.parse(zip.getEntry("manifest.json")!.getData().toString("utf-8"));
}

function readPlanJson(buffer: Buffer): LearningPlan {
  const zip = new AdmZip(buffer);
  const entry = zip.getEntry("plan.json");
  assert.ok(entry, "plan.json 应存在于包内");
  return JSON.parse(entry!.getData().toString("utf-8")) as LearningPlan;
}

function packedNodeIds(buffer: Buffer): string[] {
  const zip = new AdmZip(buffer);
  return zip.getEntries()
    .filter((e) => !e.isDirectory && /^nodes\/[^/]+\/node\.json$/.test(e.entryName))
    .map((e) => e.entryName.split("/")[1]!)
    .sort();
}

/** 直接改盘上的 learning-plan.json（用于 createPlan 覆盖不到的字段，如 prebuild） */
async function patchPlanFile(planId: string, patch: (plan: LearningPlan) => void): Promise<void> {
  const file = path.join(TEST_DIR, USER, "learning-plan.json");
  const data = await fse.readJson(file);
  const plan = (data.plans as LearningPlan[]).find((p) => p.id === planId);
  assert.ok(plan, `plan ${planId} 应已在盘上`);
  patch(plan);
  await fse.writeJson(file, data, { spaces: 2 });
}

describe("exportSubtreePlan · 纯计划包（S09/S10/S20）", () => {
  it("S09 withPages=false → kind=plan / root_id=plan:{id} / 有 plan.json / 无 nodes/", async () => {
    await addPage("pythagoras", "勾股定理");
    const planId = await seedPlan({ concepts: [{ id: "c1", node_id: "pythagoras" }] });

    const result = await shareService.exportSubtreePlan(USER, planId, false);

    assert.equal(result.downgraded, false);
    assert.equal(result.deadLinks, 0);
    assert.equal(result.pageCount, 0);
    const manifest = readManifest(result.buffer);
    assert.equal(manifest.kind, "plan");
    assert.equal(manifest.root_id, `plan:${planId}`);
    assert.equal(manifest.plan_id, planId);
    assert.equal(manifest.format_version, CURRENT_FORMAT_VERSION);
    assert.equal(manifest.data_version, CURRENT_DATA_VERSION);
    assert.equal(manifest.exported_at, NOW);
    assert.equal(manifest.page_ids, undefined);
    assert.deepEqual(packedNodeIds(result.buffer), []);
  });

  it("S10 plan.json 是计划全量且与盘上一致", async () => {
    await addPage("pythagoras", "勾股定理");
    const planId = await seedPlan({
      prerequisites: [{ id: "pre-1" }],
      concepts: [{ id: "c1", node_id: "pythagoras" }, { id: "c2" }],
      applications: [{ id: "app-1" }],
      extensions: [{ id: "ext-1" }],
    });

    const dumped = readPlanJson((await shareService.exportSubtreePlan(USER, planId, false)).buffer);
    const onDisk = await planService.getPlan(USER, planId);

    assert.deepEqual(dumped, onDisk);
    assert.equal(dumped.concepts.length, 2);
    assert.equal(dumped.applications.length, 1);
    assert.equal(dumped.extensions.length, 1);
    // 2026-10-03 隐式前置探测：createPlan 会用内置图并集补全前置（勾股定理图里有前置），
    // 故长度不再等于传入条数；本用例真正要验的是"包内 plan.json == 盘上计划"（上面的 deepEqual）。
    assert.ok(
      dumped.prerequisites.length >= 1 && dumped.prerequisites.some((p) => p.id === "pre-1"),
      `导出计划应含传入的 pre-1，实际=[${dumped.prerequisites.map((p) => p.id).join("、")}]`,
    );
  });

  it("S20 计划里有链接但选纯计划模式 → 仍不出 nodes/（包形态只由 withPages 决定）", async () => {
    await addPage("pythagoras", "勾股定理");
    const planId = await seedPlan({ concepts: [{ id: "c1", node_id: "pythagoras" }] });

    const result = await shareService.exportSubtreePlan(USER, planId, false);
    assert.deepEqual(packedNodeIds(result.buffer), []);
    assert.equal(readManifest(result.buffer).kind, "plan");
  });
});

describe("exportSubtreePlan · 含页面包（S11/S12/S17/S18）", () => {
  it("S11 withPages=true → kind=plan-with-pages、page_ids 保序、nodes/ 与之一致", async () => {
    await addPage("page-a", "A");
    await addPage("page-b", "B");
    await addPage("page-c", "C");
    const planId = await seedPlan({
      prerequisites: [{ id: "pre", node_id: "page-a" }],
      concepts: [{ id: "c1", node_id: "page-b", tasks: [{ task_type: "intro", node_id: "page-c" }] }],
    });

    const result = await shareService.exportSubtreePlan(USER, planId, true);

    assert.equal(result.downgraded, false);
    assert.equal(result.deadLinks, 0);
    assert.equal(result.pageCount, 3);
    const manifest = readManifest(result.buffer);
    assert.equal(manifest.kind, "plan-with-pages");
    assert.equal(manifest.plan_id, planId);
    assert.deepEqual(manifest.page_ids, ["page-a", "page-b", "page-c"]);
    assert.deepEqual(packedNodeIds(result.buffer), ["page-a", "page-b", "page-c"]);
    assert.ok(readPlanJson(result.buffer).id === planId, "含页面包同样带 plan.json");
  });

  it("S11b 去重：同一 node 被多处引用只出现一次", async () => {
    await addPage("page-a", "A");
    await addPage("page-b", "B");
    const planId = await seedPlan({
      prerequisites: [{ id: "pre", node_id: "page-a" }],
      concepts: [{ id: "c1", node_id: "page-b", tasks: [{ task_type: "intro", node_id: "page-a" }] }],
    });

    const result = await shareService.exportSubtreePlan(USER, planId, true);
    assert.deepEqual(readManifest(result.buffer).page_ids, ["page-a", "page-b"]);
    assert.equal(result.pageCount, 2);
  });

  it("S12 链向已删节点 → 跳过并计入 deadLinks，不进 page_ids / nodes/", async () => {
    await addPage("page-a", "A");
    const planId = await seedPlan({
      concepts: [
        { id: "c1", node_id: "page-a" },
        { id: "c2", node_id: "ghost" },
      ],
    });

    const result = await shareService.exportSubtreePlan(USER, planId, true);

    assert.equal(result.deadLinks, 1);
    assert.deepEqual(readManifest(result.buffer).page_ids, ["page-a"]);
    assert.deepEqual(packedNodeIds(result.buffer), ["page-a"]);
    assert.equal(result.downgraded, false);
  });

  it("S17 节点有结构无 HTML → 照常出 node.json 且进 page_ids", async () => {
    await addStructureOnly("skeleton", "只有结构");
    const planId = await seedPlan({ concepts: [{ id: "c1", node_id: "skeleton" }] });

    const result = await shareService.exportSubtreePlan(USER, planId, true);
    assert.deepEqual(readManifest(result.buffer).page_ids, ["skeleton"]);
    assert.deepEqual(packedNodeIds(result.buffer), ["skeleton"]);
    const zip = new AdmZip(result.buffer);
    assert.equal(zip.getEntry("nodes/skeleton/node.json") !== null, true);
    assert.equal(
      zip.getEntries().some((e) => e.entryName.endsWith(".html")),
      false,
      "无 HTML 的节点不应凭空多出 html",
    );
  });

  it("S18 节点 node.json 被删 → 地图快照读不到 ⇒ 该链接按死链处理（不会产出半截 nodes/ 条目）", async () => {
    await addPage("page-a", "A");
    await addPage("page-b", "B");
    const planId = await seedPlan({
      concepts: [{ id: "c1", node_id: "page-a" }, { id: "c2", node_id: "page-b" }],
    });
    // 制造"地图里还挂着 id、但节点文件已不可读"的形态
    await fse.remove(path.join(TEST_DIR, USER, "nodes", "page-b", "node.json"));

    const result = await shareService.exportSubtreePlan(USER, planId, true);

    assert.equal(result.deadLinks, 1);
    assert.deepEqual(readManifest(result.buffer).page_ids, ["page-a"]);
    assert.deepEqual(packedNodeIds(result.buffer), ["page-a"]);
  });

  it("S21 TOCTOU：readFullMap 快照与 packZip 之间节点被删 → page_ids 不得列出包内没有的页面", async () => {
    await addPage("page-a", "A");
    await addPage("page-b", "B");
    const planId = await seedPlan({
      concepts: [{ id: "c1", node_id: "page-a" }, { id: "c2", node_id: "page-b" }],
    });

    // 模拟并发删除：快照已读到 page-b，但打包前它的 node.json 被移除。
    class DeletingMap extends MapService {
      async readFullMap(userId: string): Promise<Awaited<ReturnType<MapService["readFullMap"]>>> {
        const snapshot = await super.readFullMap(userId);
        await fse.remove(path.join(this.nodeDir(userId, "page-b"), "node.json"));
        return snapshot;
      }
    }
    const toctouService = new ShareService(new DeletingMap(TEST_DIR), { nowFn: () => NOW });

    const result = await toctouService.exportSubtreePlan(USER, planId, true);

    assert.equal(result.pageCount, 1);
    assert.equal(result.deadLinks, 1);
    assert.deepEqual(readManifest(result.buffer).page_ids, ["page-a"]);
    assert.deepEqual(packedNodeIds(result.buffer), ["page-a"]);
  });

  it("S22 同一计划两条含页面导出并发 → 均成功且结果一致（导出只读，无相互干扰）", async () => {
    await addPage("page-a", "A");
    await addPage("page-b", "B");
    const planId = await seedPlan({
      concepts: [{ id: "c1", node_id: "page-a" }, { id: "c2", node_id: "page-b" }],
    });

    const [r1, r2] = await Promise.all([
      shareService.exportSubtreePlan(USER, planId, true),
      shareService.exportSubtreePlan(USER, planId, true),
    ]);

    assert.equal(r1.pageCount, 2);
    assert.equal(r2.pageCount, 2);
    assert.deepEqual(readManifest(r1.buffer).page_ids, ["page-a", "page-b"]);
    assert.deepEqual(readManifest(r2.buffer).page_ids, ["page-a", "page-b"]);
  });
});

describe("exportSubtreePlan · 零页面自动降级（S13/S14）", () => {
  it("S13 计划零链接 + withPages=true → 降级纯计划包并带降级说明", async () => {
    const planId = await seedPlan({ concepts: [{ id: "c1" }, { id: "c2" }] });

    const result = await shareService.exportSubtreePlan(USER, planId, true);

    assert.equal(result.downgraded, true);
    assert.equal(result.note, PLAN_EXPORT_DOWNGRADE_NOTE);
    assert.equal(result.pageCount, 0);
    const manifest = readManifest(result.buffer);
    assert.equal(manifest.kind, "plan");
    assert.equal(manifest.plan_id, planId);
    assert.equal(manifest.page_ids, undefined);
    assert.deepEqual(packedNodeIds(result.buffer), []);
    assert.equal(readPlanJson(result.buffer).id, planId, "降级包仍带 plan.json");
  });

  it("S14 链接全部指向已删节点 + withPages=true → 同样降级（deadLinks 如实计数）", async () => {
    const planId = await seedPlan({
      concepts: [{ id: "c1", node_id: "ghost-1" }, { id: "c2", node_id: "ghost-2" }],
    });

    const result = await shareService.exportSubtreePlan(USER, planId, true);

    assert.equal(result.downgraded, true);
    assert.equal(result.note, PLAN_EXPORT_DOWNGRADE_NOTE);
    assert.equal(result.deadLinks, 2);
    assert.equal(readManifest(result.buffer).kind, "plan");
  });

  it("S14b 只有一条链接且它是死链 → 降级（不能产出空 page_ids 的 with-pages 包）", async () => {
    const planId = await seedPlan({ concepts: [{ id: "c1", node_id: "ghost" }] });

    const result = await shareService.exportSubtreePlan(USER, planId, true);
    assert.equal(result.downgraded, true);
    assert.equal(result.deadLinks, 1);
    assert.equal(readManifest(result.buffer).kind, "plan");
  });
});

describe("exportSubtreePlan · prebuild 与异常（S15/S16/S19）", () => {
  it("S15 prebuild=running → 包内 plan.json 去掉 prebuild，且落盘数据不动", async () => {
    await addPage("page-a", "A");
    const planId = await seedPlan({ concepts: [{ id: "c1", node_id: "page-a" }] });
    await patchPlanFile(planId, (plan) => {
      plan.prebuild = { batch_id: "batch-1", scope: "full", status: "running" };
    });

    const result = await shareService.exportSubtreePlan(USER, planId, false);
    const dumped = readPlanJson(result.buffer);
    assert.equal(dumped.prebuild, undefined, "生成中的占位不得随包迁移");

    const onDisk = await planService.getPlan(USER, planId);
    assert.equal(onDisk?.prebuild?.status, "running", "落盘数据必须原样保留");
  });

  it("S16 prebuild=completed → 原样保留（只有 running 才置空）", async () => {
    const planId = await seedPlan({ concepts: [{ id: "c1" }] });
    await patchPlanFile(planId, (plan) => {
      plan.prebuild = { batch_id: "batch-1", scope: "full", status: "completed" };
    });

    const dumped = readPlanJson((await shareService.exportSubtreePlan(USER, planId, false)).buffer);
    assert.equal(dumped.prebuild?.status, "completed");
  });

  it("S15b 含页面路径同样置空 running 的 prebuild（两条打包路径的 plan.json 一致）", async () => {
    await addPage("page-a", "A");
    const planId = await seedPlan({ concepts: [{ id: "c1", node_id: "page-a" }] });
    await patchPlanFile(planId, (plan) => {
      plan.prebuild = { batch_id: "batch-1", scope: "full", status: "running" };
    });

    const result = await shareService.exportSubtreePlan(USER, planId, true);
    assert.equal(readManifest(result.buffer).kind, "plan-with-pages");
    assert.equal(readPlanJson(result.buffer).prebuild, undefined, "含页面包同样不得携带生成中占位");
    assert.equal((await planService.getPlan(USER, planId))?.prebuild?.status, "running", "落盘数据不受影响");
  });

  it("S19 计划不存在 → 抛 Plan not found（路由据此映射 404）", async () => {
    await assert.rejects(
      () => shareService.exportSubtreePlan(USER, "no-such-plan", false),
      /Plan not found: no-such-plan/,
    );
    await assert.rejects(
      () => shareService.exportSubtreePlan(USER, "no-such-plan", true),
      /Plan not found: no-such-plan/,
    );
  });

  it("S19b goal_concept 为空串的计划照样能导出（导出不依赖容器命名）", async () => {
    const planId = await seedPlan({ concepts: [{ id: "c1" }] });
    await patchPlanFile(planId, (plan) => { plan.goal_concept = ""; });

    const result = await shareService.exportSubtreePlan(USER, planId, false);
    assert.equal(readManifest(result.buffer).plan_id, planId);
  });

  it("includes readable notes in plan-with-pages and counts missing note bodies as dead links", async () => {
    await mapService.addNoteNode(USER, "math", {
      id: "area-notes",
      label: "Area notes",
      node_type: "page:note",
      note_uid: randomUUID(),
    });
    await fse.writeFile(
      path.join(mapService.nodeDir(USER, "area-notes"), "note.md"),
      "# Note body\n",
      "utf8",
    );
    await mapService.addNoteNode(USER, "math", {
      id: "broken-note",
      label: "Broken note",
      node_type: "page:note",
      note_uid: randomUUID(),
    });
    const planId = await seedPlan({
      concepts: [
        { id: "c1", node_id: "area-notes" },
        { id: "c2", node_id: "broken-note" },
      ],
    });
    const result = await shareService.exportSubtreePlan(USER, planId, true);
    const manifest = readManifest(result.buffer);
    assert.equal(manifest.kind, "plan-with-pages");
    assert.deepEqual(manifest.page_ids, ["area-notes"]);
    assert.equal(result.deadLinks, 1);
    const notes = manifest.notes as Array<{ node_id: string }>;
    assert.equal(notes.length, 1);
    assert.equal(notes[0]!.node_id, "area-notes");
    const zip = new AdmZip(result.buffer);
    assert.equal(
      zip.getEntry("nodes/area-notes/note.md")!.getData().toString("utf-8"),
      "# Note body\n",
    );
    assert.equal(zip.getEntry("nodes/broken-note/node.json"), null);
  });
});
