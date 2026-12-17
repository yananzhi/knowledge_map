import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import archiver from "archiver";
import AdmZip from "adm-zip";
import { Writable } from "node:stream";
import { shareRoutes, classifyPlanExportError, parseWithPages, PLAN_EXPORT_NOTE_HEADER } from "./share.js";
import { MapService } from "../services/map-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { CURRENT_DATA_VERSION, ShareZipManifestSchema } from "@knowledge-world/shared";
import { CURRENT_FORMAT_VERSION } from "../services/share-migrators.js";

/**
 * 计划导出下载端点正交用例 R21–R27（子任务 2）。
 * 用例矩阵见 plan/tmp/2026-09-25-export-backend-orthogonal.md §3.3 / §3.4。
 */

const TEST_DIR = path.join(process.cwd(), "data-test-share-export-plan-api");
const USER = "user1";
const NOW = "2026-09-25T00:00:00.000Z";

let app: Fastify.FastifyInstance;
let mapService: MapService;
let planService: LearningPlanService;

async function buildZip(manifest: unknown, files: Record<string, string>): Promise<Buffer> {
  const archive = archiver("zip", { zlib: { level: 6 } });
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) { chunks.push(chunk); cb(); },
  });
  archive.pipe(sink);
  archive.append(JSON.stringify(manifest, null, 2), { name: "manifest.json" });
  for (const [name, content] of Object.entries(files)) archive.append(content, { name });
  await archive.finalize();
  await new Promise<void>((resolve) => {
    if (sink.writableEnded) resolve();
    else sink.on("finish", () => resolve());
  });
  return Buffer.concat(chunks);
}

beforeEach(async () => {
  await removeDirWithRetry(TEST_DIR);
  await fse.ensureDir(TEST_DIR);

  app = Fastify();
  app.register(cors, { origin: true });
  // ZIP 上传体收成 Buffer 的逻辑在 createApp 里（app.ts），测试自建实例需照搬，
  // 否则 POST /import 的 application/zip 会以 415 被拒。
  app.addContentTypeParser("application/zip", { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });
  const testMapService = new MapService(TEST_DIR);
  app.decorate("mapService", testMapService);
  await app.register(shareRoutes);
  await app.ready();

  mapService = new MapService(TEST_DIR);
  await mapService.initUser(USER, [{ id: "math", label: "数学" }]);
  let seq = 0;
  planService = new LearningPlanService(new MapService(TEST_DIR), {
    nowFn: () => NOW,
    idGen: () => `plan-${++seq}`,
  });
});

afterEach(async () => {
  await app.close();
  await removeDirWithRetry(TEST_DIR);
});

async function addPage(id: string, label: string): Promise<void> {
  await mapService.addNode(USER, "math", {
    id, label, parent: "math", children: [], status: "unvisited",
    relations: [], tags: [], html_files: [], node_type: "knowledge", level: "general",
  });
  await mapService.addHtmlFile(USER, id, `${id}.html`, `<h1>${label}</h1>`);
}

async function seedPlan(conceptNodeIds: Array<string | undefined>): Promise<string> {
  const plan = await planService.createPlan(USER, {
    goal: "学习勾股定理",
    goal_concept: "勾股定理",
    overview: { purpose: "测量", status: "pending" },
    prerequisites: [],
    concepts: conceptNodeIds.map((nodeId, i) => ({
      id: `c${i}`, parent_id: null, concept: `c${i}`, mastery: "unknown" as const,
      is_prerequisite: false, depends_on: [], status: "pending" as const, tasks: [],
      ...(nodeId !== undefined ? { node_id: nodeId } : {}),
    })),
    applications: [],
    extensions: [],
  });
  return plan.id;
}

function dispositionOf(res: { headers: Record<string, unknown> }): string {
  return String(res.headers["content-disposition"] ?? "");
}

/** 把盘上的 plan id 改成给定值（路由用例需要特殊字符 id 时用） */
async function renamePlan(oldId: string, newId: string): Promise<void> {
  const file = path.join(TEST_DIR, USER, "learning-plan.json");
  const data = await fse.readJson(file);
  const plan = (data.plans as Array<{ id: string }>).find((p) => p.id === oldId);
  assert.ok(plan, `plan ${oldId} 应已在盘上`);
  plan.id = newId;
  await fse.writeJson(file, data, { spaces: 2 });
}

describe("GET /api/share/:userId/export-plan/:planId（R21–R26）", () => {
  it("R21 with_pages=1 → 200 + zip 响应头 + {planId}-plan-with-pages.zip", async () => {
    await addPage("page-a", "A");
    const planId = await seedPlan(["page-a"]);

    const res = await app.inject({ method: "GET", url: `/api/share/${USER}/export-plan/${planId}?with_pages=1` });

    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-type"], "application/zip");
    assert.match(dispositionOf(res), new RegExp(`filename="${planId}-plan-with-pages\\.zip"`));
    const manifest = JSON.parse(new AdmZip(res.rawPayload).getEntry("manifest.json")!.getData().toString("utf-8"));
    assert.equal(manifest.kind, "plan-with-pages");
    assert.deepEqual(manifest.page_ids, ["page-a"]);
  });

  it("R22 with_pages=0 → 200 + {planId}-plan.zip + 包内无 nodes/", async () => {
    await addPage("page-a", "A");
    const planId = await seedPlan(["page-a"]);

    const res = await app.inject({ method: "GET", url: `/api/share/${USER}/export-plan/${planId}?with_pages=0` });

    assert.equal(res.statusCode, 200);
    assert.match(dispositionOf(res), new RegExp(`filename="${planId}-plan\\.zip"`));
    const zip = new AdmZip(res.rawPayload);
    assert.equal(JSON.parse(zip.getEntry("manifest.json")!.getData().toString("utf-8")).kind, "plan");
    assert.equal(zip.getEntries().some((e) => e.entryName.startsWith("nodes/")), false);
  });

  it("R23 计划不存在 → 404，错误体点名 planId，且不是 500", async () => {
    const res = await app.inject({ method: "GET", url: `/api/share/${USER}/export-plan/missing-plan?with_pages=0` });

    assert.equal(res.statusCode, 404);
    assert.match(res.json().error, /Plan not found: missing-plan/);
  });

  it("R24 非法 with_pages → 400（不得静默当成 0）", async () => {
    const planId = await seedPlan([undefined]);

    for (const bad of ["maybe", "2", "", "true"]) {
      const res = await app.inject({ method: "GET", url: `/api/share/${USER}/export-plan/${planId}?with_pages=${bad}` });
      assert.equal(res.statusCode, 400, `with_pages=${JSON.stringify(bad)} 应 400`);
    }
  });

  it("R25 缺省 with_pages → 等价 0（纯计划包）", async () => {
    await addPage("page-a", "A");
    const planId = await seedPlan(["page-a"]);

    const res = await app.inject({ method: "GET", url: `/api/share/${USER}/export-plan/${planId}` });

    assert.equal(res.statusCode, 200);
    assert.match(dispositionOf(res), new RegExp(`filename="${planId}-plan\\.zip"`));
    assert.equal(JSON.parse(new AdmZip(res.rawPayload).getEntry("manifest.json")!.getData().toString("utf-8")).kind, "plan");
  });

  it("R26 零页面 + with_pages=1 → 200 降级包：响应头带降级说明、文件名按实际形态", async () => {
    const planId = await seedPlan([undefined, undefined]);

    const res = await app.inject({ method: "GET", url: `/api/share/${USER}/export-plan/${planId}?with_pages=1` });

    assert.equal(res.statusCode, 200);
    assert.equal(res.headers[PLAN_EXPORT_NOTE_HEADER.toLowerCase()], "downgraded-no-links");
    assert.match(dispositionOf(res), new RegExp(`filename="${planId}-plan\\.zip"`));
    assert.equal(JSON.parse(new AdmZip(res.rawPayload).getEntry("manifest.json")!.getData().toString("utf-8")).kind, "plan");
  });

  it("R26b 正常含页面导出不写降级响应头（没有降级就不该有这个头）", async () => {
    await addPage("page-a", "A");
    const planId = await seedPlan(["page-a"]);

    const res = await app.inject({ method: "GET", url: `/api/share/${USER}/export-plan/${planId}?with_pages=1` });
    assert.equal(res.headers[PLAN_EXPORT_NOTE_HEADER.toLowerCase()], undefined);
  });

  it("R33 部分死链 → 200 且挂 X-Dead-Links/X-Actual-Kind，文件名保持实际形态", async () => {
    await addPage("page-a", "A");
    const planId = await seedPlan(["page-a", "ghost"]);

    const res = await app.inject({ method: "GET", url: `/api/share/${USER}/export-plan/${planId}?with_pages=1` });

    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["x-dead-links"], "1");
    assert.equal(res.headers["x-actual-kind"], "plan-with-pages");
    assert.equal(res.headers[PLAN_EXPORT_NOTE_HEADER.toLowerCase()], undefined);
    assert.match(dispositionOf(res), new RegExp(`filename="${planId}-plan-with-pages\\.zip"`));
    const manifest = JSON.parse(new AdmZip(res.rawPayload).getEntry("manifest.json")!.getData().toString("utf-8"));
    assert.deepEqual(manifest.page_ids, ["page-a"]);
  });

  it("R27 导出是只读操作：不写盘、不建 git 快照（快照机制只属于导入）", async () => {
    await addPage("page-a", "A");
    const planId = await seedPlan(["page-a"]);
    const planFile = path.join(TEST_DIR, USER, "learning-plan.json");
    const mapFile = path.join(TEST_DIR, USER, "map.json");
    const beforePlan = await fse.readFile(planFile, "utf-8");
    const beforeMap = await fse.readFile(mapFile, "utf-8");

    await app.inject({ method: "GET", url: `/api/share/${USER}/export-plan/${planId}?with_pages=1` });
    await app.inject({ method: "GET", url: `/api/share/${USER}/export-plan/${planId}?with_pages=0` });

    assert.equal(await fse.readFile(planFile, "utf-8"), beforePlan, "学习计划文件不应被导出改动");
    assert.equal(await fse.readFile(mapFile, "utf-8"), beforeMap, "地图文件不应被导出改动");
    assert.equal(await fse.pathExists(path.join(TEST_DIR, USER, ".git")), false, "导出不得触发 git 快照");
  });

  it("R27b 导入路由的快照接线仍在（响应带 commit_hash / post_commit_hash 两键）", async () => {
    const zip = await buildZip(
      {
        format_version: CURRENT_FORMAT_VERSION,
        data_version: CURRENT_DATA_VERSION,
        root_id: "algebra",
        exported_at: NOW,
      },
      {
        "nodes/algebra/node.json": JSON.stringify({
          id: "algebra", label: "代数", status: "unvisited", children: [], relations: [],
          tags: [], level: "general", node_type: "knowledge", html_files: [],
        }),
      },
    );

    const res = await app.inject({
      method: "POST",
      url: `/api/share/${USER}/import?parent_id=root`,
      headers: { "content-type": "application/zip" },
      payload: zip,
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok("commit_hash" in body, "导入前快照的返回字段不得被移除");
    assert.ok("post_commit_hash" in body, "导入后快照的返回字段不得被移除");
  });

  it("R27c 导出端点路由未被 export/:nodeId 参数路由吞掉（字面段优先）", async () => {
    await addPage("page-a", "A");
    const planId = await seedPlan(["page-a"]);

    // 若被 `export/:nodeId` 吞掉，nodeId 会取到 "export-plan" 并回 500（node not found）
    const res = await app.inject({ method: "GET", url: `/api/share/${USER}/export-plan/${planId}?with_pages=0` });
    assert.equal(res.statusCode, 200);

    // 反向确认既有端点没被新路由遮蔽
    const legacy = await app.inject({ method: "GET", url: `/api/share/${USER}/export/page-a` });
    assert.equal(legacy.statusCode, 200);
    assert.match(dispositionOf(legacy), /filename="page-a-share\.zip"/);
  });

  it("R28 planId 含双引号 → 文件名清理，仍 200 且 quoted-string 不被提前闭合", async () => {
    await addPage("page-a", "A");
    const planId = await seedPlan(["page-a"]);
    await renamePlan(planId, `we"ird`);

    const res = await app.inject({
      method: "GET",
      url: `/api/share/${USER}/export-plan/${encodeURIComponent(`we"ird`)}?with_pages=0`,
    });

    assert.equal(res.statusCode, 200);
    assert.match(dispositionOf(res), /filename="we_ird-plan\.zip"/);
  });

  it("R28b planId 含换行 → 不因非法 header 值 500，文件名换行被清理", async () => {
    await addPage("page-a", "A");
    const planId = await seedPlan(["page-a"]);
    await renamePlan(planId, "a\nb");

    const res = await app.inject({
      method: "GET",
      url: `/api/share/${USER}/export-plan/${encodeURIComponent("a\nb")}?with_pages=0`,
    });

    assert.equal(res.statusCode, 200);
    const disp = dispositionOf(res);
    assert.match(disp, /filename="a_b-plan\.zip"/);
    assert.equal(disp.includes("\n"), false);
  });

  it("R29 readFullMap 抛错 → 500 兜底（不误判 404、不挂起）", async () => {
    const planId = await seedPlan([undefined]);
    const ms = (app as unknown as { mapService: MapService }).mapService;
    (ms as unknown as { readFullMap: () => Promise<never> }).readFullMap = async () => {
      throw new Error("boom: map read failed");
    };

    const res = await app.inject({ method: "GET", url: `/api/share/${USER}/export-plan/${planId}?with_pages=1` });

    assert.equal(res.statusCode, 500);
    assert.match(res.json().error, /map read failed/);
  });
});

describe("导出错误分类与参数解析（E27–E30，纯函数）", () => {
  it("E27 计划缺失 → 404", () => {
    assert.deepEqual(classifyPlanExportError(new Error("Plan not found: p1")), {
      status: 404,
      message: "Plan not found: p1",
    });
  });

  it("E28 未来包格式版本 → 400 且提示升级应用", () => {
    const mapped = classifyPlanExportError(
      new Error("manifest format_version 9 not supported, upgrade required (current: 2)"),
    );
    assert.equal(mapped.status, 400);
    assert.match(mapped.message, /请升级应用/);
  });

  it("E29 zod 校验失败 → 400 且带上具体校验问题", () => {
    const zodErr = ShareZipManifestSchema.safeParse({ format_version: 2, root_id: "plan:p1", kind: "plan", exported_at: NOW });
    assert.equal(zodErr.success, false);
    const mapped = classifyPlanExportError(zodErr.success ? new Error("unreachable") : zodErr.error);
    assert.equal(mapped.status, 400);
    assert.match(mapped.message, /plan_id/);
  });

  it("E30 未知错误 → 500 兜底", () => {
    assert.equal(classifyPlanExportError(new Error("disk on fire")).status, 500);
    assert.equal(classifyPlanExportError("not an error").status, 500);
  });

  it("E31 with_pages 解析：缺省=0、'0'/'1' 各归其位、其余为 null", () => {
    assert.equal(parseWithPages(undefined), false);
    assert.equal(parseWithPages("0"), false);
    assert.equal(parseWithPages("1"), true);
    assert.equal(parseWithPages(""), null);
    assert.equal(parseWithPages("true"), null);
    assert.equal(parseWithPages(["1", "0"]), null);
  });

  it("E32 内部错误里恰好含 not found → 仍 500（不得误判成计划缺失 404）", () => {
    assert.equal(classifyPlanExportError(new Error("ENOENT: map.json not found")).status, 500);
  });
});
