import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import archiver from "archiver";
import AdmZip from "adm-zip";
import path from "node:path";
import { Writable } from "node:stream";
import { MapService } from "./map-service.js";
import { ShareService } from "./share-service.js";
import { upgradeManifest, CURRENT_FORMAT_VERSION } from "./share-migrators.js";
import { ShareZipManifestSchema, CURRENT_DATA_VERSION } from "@knowledge-world/shared";

/**
 * 包契约端到端用例 C17–C23（子任务 1）。
 *
 * 三维入口里的第三维：真实 ZIP → `ShareService.parsePackage` / 包内 `manifest.json` 直读。
 * 设计口径见 plan/tmp/2026-09-25-package-contract-orthogonal.md §3。
 */

const TEST_DIR = path.join(process.cwd(), "data-test-share-plan-package");

/** 手工构造 ZIP Buffer（照搬 share-service.test.ts / cross-func-v2 的 buildZip 模式） */
async function buildZip(manifest: unknown, files: Record<string, string>): Promise<Buffer> {
  const archive = archiver("zip", { zlib: { level: 6 } });
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) {
      chunks.push(chunk);
      cb();
    },
  });
  archive.pipe(sink);
  archive.append(JSON.stringify(manifest, null, 2), { name: "manifest.json" });
  for (const [name, content] of Object.entries(files)) {
    archive.append(content, { name });
  }
  await archive.finalize();
  await new Promise<void>((resolve) => {
    if (sink.writableEnded) resolve();
    else sink.on("finish", () => resolve());
  });
  return Buffer.concat(chunks);
}

function nodeJson(id: string, label: string): string {
  return JSON.stringify({
    id,
    label,
    status: "unvisited",
    children: [],
    relations: [],
    tags: [],
    level: "general",
    node_type: "knowledge",
    html_files: [],
  });
}

const EXPORTED_AT = "2026-09-25T00:00:00.000Z";

describe("share 包契约 · parsePackage 端到端（C17–C23）", () => {
  let service: ShareService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new ShareService(new MapService(TEST_DIR));
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("C17 kind=plan 的包：manifest 可解析，但纯子树读取器按『零节点』拒绝（Step 3 的 parsePlanPackage 负责）", async () => {
    const zip = await buildZip(
      {
        format_version: 2,
        data_version: CURRENT_DATA_VERSION,
        root_id: "plan:plan-abc",
        kind: "plan",
        plan_id: "plan-abc",
        exported_at: EXPORTED_AT,
      },
      { "plan.json": JSON.stringify({ id: "plan-abc", goal: "学勾股定理" }) },
    );

    // 1) 包内 manifest.json 满足新契约
    const manifestRaw = JSON.parse(new AdmZip(zip).getEntry("manifest.json")!.getData().toString("utf-8"));
    const manifest = ShareZipManifestSchema.parse(manifestRaw);
    assert.equal(manifest.kind, "plan");
    assert.equal(manifest.plan_id, "plan-abc");

    // 2) 旧读取器（只认 nodes/）对无 nodes 的包按既有语义拒绝——这正是 Step 3 要新增 parsePlanPackage 的原因
    await assert.rejects(
      () => service.parsePackage(zip),
      /contains no nodes/,
    );
  });

  it("C18 kind=plan-with-pages 的包：manifest 与 nodes 双通，page_ids 保序", async () => {
    const zip = await buildZip(
      {
        format_version: 2,
        data_version: CURRENT_DATA_VERSION,
        root_id: "plan:plan-abc",
        kind: "plan-with-pages",
        plan_id: "plan-abc",
        page_ids: ["math", "algebra"],
        exported_at: EXPORTED_AT,
      },
      {
        "plan.json": JSON.stringify({ id: "plan-abc", goal: "学勾股定理" }),
        "nodes/math/node.json": nodeJson("math", "数学"),
        "nodes/algebra/node.json": nodeJson("algebra", "代数"),
      },
    );

    const pkg = await service.parsePackage(zip);
    assert.equal(pkg.manifest.kind, "plan-with-pages");
    assert.equal(pkg.manifest.plan_id, "plan-abc");
    assert.deepEqual(pkg.manifest.page_ids, ["math", "algebra"]);
    assert.equal(pkg.nodes.size, 2);
  });

  it("C19 v1 旧包（无 kind）端到端按纯子树读，零回归", async () => {
    const zip = await buildZip(
      {
        format_version: 1,
        data_version: CURRENT_DATA_VERSION,
        root_id: "math",
        exported_at: EXPORTED_AT,
      },
      { "nodes/math/node.json": nodeJson("math", "数学") },
    );

    const pkg = await service.parsePackage(zip);
    assert.equal(pkg.manifest.kind, "subtree");
    assert.equal(pkg.manifest.format_version, CURRENT_FORMAT_VERSION);
    assert.equal(pkg.manifest.root_id, "math");
    assert.equal(pkg.nodes.get("math")!.node.label, "数学");
  });

  it("C20 未来 format_version 的包 → 拒绝并提示升级", async () => {
    const zip = await buildZip(
      {
        format_version: CURRENT_FORMAT_VERSION + 1,
        data_version: CURRENT_DATA_VERSION,
        root_id: "math",
        exported_at: EXPORTED_AT,
      },
      { "nodes/math/node.json": nodeJson("math", "数学") },
    );

    await assert.rejects(() => service.parsePackage(zip), /upgrade required/);
  });

  it("C21 未来 data_version 的包 → 服务层英文原文（中文只在路由 classifier 统一转）", async () => {
    const zip = await buildZip(
      {
        format_version: CURRENT_FORMAT_VERSION,
        data_version: CURRENT_DATA_VERSION + 1,
        root_id: "math",
        exported_at: EXPORTED_AT,
      },
      { "nodes/math/node.json": nodeJson("math", "数学") },
    );

    await assert.rejects(() => service.parsePackage(zip), /upgrade required/);
  });

  it("C22 新版 exportSubtree 产物被新版读回：kind=subtree、format_version=当前", async () => {
    const mapService = new MapService(TEST_DIR);
    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);
    await mapService.addNode("user1", "math", {
      id: "algebra", label: "代数", parent: "math", children: [],
      status: "unvisited", relations: [], tags: [], html_files: [],
      node_type: "knowledge", level: "general",
    });
    await mapService.addHtmlFile("user1", "algebra", "algebra.html", "<h1>代数</h1>");

    const zip = await service.exportSubtree("user1", "algebra");
    const pkg = await service.parsePackage(zip);
    assert.equal(pkg.manifest.kind, "subtree");
    assert.equal(pkg.manifest.format_version, CURRENT_FORMAT_VERSION);
    assert.equal(pkg.manifest.plan_id, undefined);
    assert.ok(pkg.nodes.get("algebra"));
  });

  it("C23 kind=plan-with-pages 但缺 page_ids → 端到端同样被拒绝（规则不在 zip 层被绕过）", async () => {
    const zip = await buildZip(
      {
        format_version: 2,
        data_version: CURRENT_DATA_VERSION,
        root_id: "plan:plan-abc",
        kind: "plan-with-pages",
        plan_id: "plan-abc",
        exported_at: EXPORTED_AT,
      },
      { "nodes/math/node.json": nodeJson("math", "数学") },
    );

    await assert.rejects(() => service.parsePackage(zip), /page_ids/);
  });
});

describe("share 包契约 · upgradeManifest 迁移链（C03/C04/C05/C06/C07/C15/C16）", () => {
  it("C03 v2 subtree manifests migrate to v3 while preserving kind", () => {
    const parsed = upgradeManifest({
      format_version: 2, data_version: 3, root_id: "math", exported_at: EXPORTED_AT,
    });
    assert.equal(parsed.format_version, CURRENT_FORMAT_VERSION);
    assert.equal(parsed.kind, "subtree");
  });

  it("C04 v1 包被迁移到当前版本并补上 kind=subtree", () => {
    const parsed = upgradeManifest({
      format_version: 1, data_version: 3, root_id: "math", exported_at: EXPORTED_AT,
    });
    assert.equal(parsed.kind, "subtree");
    assert.equal(parsed.format_version, CURRENT_FORMAT_VERSION);
    assert.equal(parsed.root_id, "math");
  });

  it("C05 missing format_version defaults to v1 and migrates to current", () => {
    const parsed = upgradeManifest({ data_version: 3, root_id: "math", exported_at: EXPORTED_AT });
    assert.equal(parsed.kind, "subtree");
    assert.equal(parsed.format_version, CURRENT_FORMAT_VERSION);
  });

  it("C06 v2 plan manifests migrate to current and preserve plan_id", () => {
    const parsed = upgradeManifest({
      format_version: 2, data_version: 3, root_id: "plan:p1", kind: "plan", plan_id: "p1",
      exported_at: EXPORTED_AT,
    });
    assert.equal(parsed.kind, "plan");
    assert.equal(parsed.plan_id, "p1");
    assert.equal(parsed.format_version, CURRENT_FORMAT_VERSION);
  });

  it("C07 v2 plan-with-pages manifests migrate to current and preserve empty page_ids", () => {
    const parsed = upgradeManifest({
      format_version: 2, data_version: 3, root_id: "plan:p1", kind: "plan-with-pages",
      plan_id: "p1", page_ids: [], exported_at: EXPORTED_AT,
    });
    assert.deepEqual(parsed.page_ids, []);
    assert.equal(parsed.format_version, CURRENT_FORMAT_VERSION);
  });

  it("C15 未来版本 + 合法 kind → 仍报版本错（版本检查先于 kind 规则）", () => {
    assert.throws(
      () => upgradeManifest({
        format_version: CURRENT_FORMAT_VERSION + 1, data_version: 3, root_id: "plan:p1",
        kind: "plan", plan_id: "p1", exported_at: EXPORTED_AT,
      }),
      /upgrade required/,
    );
  });

  it("C16 迁移不得改动 data_version（format/data 两套版本号正交）", () => {
    const parsed = upgradeManifest({
      format_version: 1, data_version: 5, root_id: "math", exported_at: EXPORTED_AT,
    });
    assert.equal(parsed.data_version, 5);
    assert.equal(parsed.format_version, CURRENT_FORMAT_VERSION);
  });

  it("C16b 计划包缺 plan_id → 迁移链末端 schema 拒绝（v2 直通路径）", () => {
    assert.throws(() => upgradeManifest({
      format_version: 2, data_version: 3, root_id: "plan:p1", kind: "plan", exported_at: EXPORTED_AT,
    }), /plan_id/);
  });
});

describe("share 包契约 · 迁移链纯度与边界（C26–C29）", () => {
  it("C26 upgradeManifest 是纯函数：同输入两次结果一致，且不修改入参（含嵌套数组）", () => {
    const input = Object.freeze({
      format_version: 1,
      data_version: 5,
      root_id: "math",
      root_ids: Object.freeze(["a", "b"]),
      exported_at: EXPORTED_AT,
    });
    const a = upgradeManifest(input);
    const b = upgradeManifest(input);
    assert.deepEqual(a, b, "同输入两次迁移结果应一致（无隐藏状态）");
    assert.notEqual(a as unknown, input, "迁移结果应是新对象");
    assert.deepEqual(input.root_ids, ["a", "b"], "入参嵌套数组被修改");
    assert.equal((input as Record<string, unknown>).kind, undefined, "迁移不得把 kind 写回入参");
  });

  it("C27 负数/小数 format_version 一律被拒绝，绝不静默解析", () => {
    for (const v of [-1, 1.5, 2.5]) {
      assert.throws(
        () => upgradeManifest({ format_version: v, data_version: 1, root_id: "math", exported_at: EXPORTED_AT }),
        `format_version=${v} 应被拒绝（不得静默通过）`,
      );
    }
  });

  it("C28 显式 kind 不被 v1→v2 migrator 覆盖（显式优先，向前兼容）", () => {
    const parsed = upgradeManifest({
      format_version: 1, data_version: 1, root_id: "plan:p1",
      kind: "plan", plan_id: "p1", exported_at: EXPORTED_AT,
    });
    assert.equal(parsed.kind, "plan");
    assert.equal(parsed.plan_id, "p1");
    assert.equal(parsed.format_version, CURRENT_FORMAT_VERSION);
  });

  it("C29 kind=plan 且 plan_id=null → 拒绝（null 不等于缺省缺失）", () => {
    const result = ShareZipManifestSchema.safeParse({
      format_version: 2, data_version: 1, root_id: "plan:p1",
      kind: "plan", plan_id: null, exported_at: EXPORTED_AT,
    });
    assert.equal(result.success, false);
  });

  it("C30 非数字 format_version（字符串/布尔/数组）被拒绝，不得被迁移循环洗成合法版本", () => {
    for (const v of ["1", "2", true, []]) {
      assert.throws(
        () => upgradeManifest({ format_version: v, data_version: 1, root_id: "math", exported_at: EXPORTED_AT }),
        `format_version=${JSON.stringify(v)} 应被拒绝（不得被迁移循环静默规范化）`,
      );
    }
  });
});

describe("share 包契约 · 版本门统一与交叉校验（C31–C35）", () => {
  it("C31 未来 data_version 在 upgradeManifest 层即被拒绝（不再分裂到第二层）", () => {
    assert.throws(
      () => upgradeManifest({
        format_version: 2, data_version: CURRENT_DATA_VERSION + 1,
        root_id: "math", exported_at: EXPORTED_AT,
      }),
      /upgrade required/,
    );
  });

  it("C33 peekPackageKind 对未来版本包重抛（不误分派到子树路）", async () => {
    const { peekPackageKind } = await import("../routes/share.js");
    const zip = await buildZip(
      {
        format_version: CURRENT_FORMAT_VERSION + 1, data_version: CURRENT_DATA_VERSION,
        root_id: "plan:plan-abc", kind: "plan", plan_id: "plan-abc", exported_at: EXPORTED_AT,
      },
      { "plan.json": JSON.stringify({ id: "plan-abc", goal: "g" }) },
    );
    assert.throws(() => peekPackageKind(zip), /upgrade required/);
  });

  it("C34 root_id 与 kind 交叉校验：子树立计划占位 / 计划包 root_id 与 plan_id 脱钩均被拒", () => {
    const subtreeBad = ShareZipManifestSchema.safeParse({
      format_version: 2, data_version: 1, root_id: "plan:math",
      kind: "subtree", exported_at: EXPORTED_AT,
    });
    assert.equal(subtreeBad.success, false);

    const planBad = ShareZipManifestSchema.safeParse({
      format_version: 2, data_version: 1, root_id: "plan:other",
      kind: "plan", plan_id: "plan-abc", exported_at: EXPORTED_AT,
    });
    assert.equal(planBad.success, false);

    const planOk = ShareZipManifestSchema.safeParse({
      format_version: 2, data_version: 1, root_id: "plan:plan-abc",
      kind: "plan", plan_id: "plan-abc", exported_at: EXPORTED_AT,
    });
    assert.equal(planOk.success, true);
  });

  it("C35 非法 data_version（0/负数/小数/字符串）被 schema 拒绝", () => {
    for (const v of [0, -1, 1.5, "1"]) {
      const result = ShareZipManifestSchema.safeParse({
        format_version: 2, data_version: v, root_id: "math", exported_at: EXPORTED_AT,
      });
      assert.equal(result.success, false, `data_version=${JSON.stringify(v)} 应被拒绝`);
    }
  });
});
