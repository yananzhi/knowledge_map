/**
 * html-archive.test.ts — 页面归档的数据层不变量（T-U1~T-U8）。
 *
 * 见 plan/tmp/2026-09-19-html-archive-design.md §6.1 的 T-U 表。
 * 归档的核心不变量：**移走一个页面不得改变"用户看到的页面"**（同 `addHtmlFile` 的绑定不变量），
 * 除非调用方显式声明 `allowBindingChange`。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService, findHtmlFiles, findPrimaryHtmlFile, resolveHtmlWriteTarget } from "../map-service.js";
import { findArchivedHtmlFiles, PrimaryPageArchiveError } from "../map/html-archive.js";
import { BindingChangeError } from "../map/html-target.js";

const TEST_DIR = path.join(process.cwd(), "data-test-html-archive");
const USER = "user1";
const subjects = [{ id: "math", label: "数学" }];

async function seedNode(service: MapService, nodeId: string, files: string[]): Promise<void> {
  await service.addNode(USER, "math", {
    id: nodeId,
    label: nodeId,
    parent: "math",
    status: "unvisited",
    children: [],
    relations: [],
    level: "general",
    tags: [],
    html_files: [...files],
  });
  const dir = path.join(TEST_DIR, USER, "nodes", nodeId);
  await fse.ensureDir(dir);
  for (const f of files) {
    await fse.outputFile(path.join(dir, f), `<h1>${f}</h1>`);
  }
}

/** 目录的递归清单（相对路径 → 内容），用于"磁盘零变化"断言。 */
async function snapshotDir(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(current: string, prefix: string): Promise<void> {
    const entries = await fse.readdir(current, { withFileTypes: true });
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path.join(current, e.name), rel);
      else out[rel] = await fse.readFile(path.join(current, e.name), "utf-8");
    }
  }
  if (await fse.pathExists(dir)) await walk(dir, "");
  return out;
}

describe("MapService 页面归档（html-archive）", () => {
  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
    await service.initUser(USER, subjects);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("T-U1: 归档非主页面 → 文件移入 archive/，html_files 只剩顶层页面", async () => {
    await seedNode(service, "demo", ["demo.html", "learn-decompose.html"]);

    const result = await service.archiveHtmlFile(USER, "demo", "learn-decompose.html");

    assert.equal(result.archived, true);
    const nodeDir = path.join(TEST_DIR, USER, "nodes", "demo");
    assert.equal(await fse.pathExists(path.join(nodeDir, "archive", "learn-decompose.html")), true);
    assert.equal(await fse.pathExists(path.join(nodeDir, "learn-decompose.html")), false);
    const node = await service.readNode(USER, "demo");
    assert.deepEqual(node.html_files, ["demo.html"]);
    assert.deepEqual(await findHtmlFiles(nodeDir), ["demo.html"]);
  });

  it("T-U2: 归档非主页面不改变 findPrimaryHtmlFile 结果（写前/写后恒等）", async () => {
    await seedNode(service, "demo", ["demo.html", "learn-decompose.html"]);
    const nodeDir = path.join(TEST_DIR, USER, "nodes", "demo");
    const before = await findPrimaryHtmlFile(nodeDir, "demo");

    const [result] = await service.archiveHtmlFiles(USER, "demo", ["learn-decompose.html"]);

    assert.equal(before, "demo.html");
    assert.equal(await findPrimaryHtmlFile(nodeDir, "demo"), before);
    assert.equal(result.primaryBefore, result.primaryAfter);
  });

  it("T-U3: 归档当前展示页 → 抛 PrimaryPageArchiveError，文件与 node.json 都不动", async () => {
    await seedNode(service, "demo", ["demo.html", "learn-decompose.html"]);
    const nodeDir = path.join(TEST_DIR, USER, "nodes", "demo");
    const snapBefore = await snapshotDir(nodeDir);
    const nodeBefore = await service.readNode(USER, "demo");

    await assert.rejects(
      () => service.archiveHtmlFile(USER, "demo", "demo.html"),
      (err: unknown) => {
        assert.ok(err instanceof PrimaryPageArchiveError, `应抛 PrimaryPageArchiveError，实际 ${String(err)}`);
        assert.equal(err.info.currentPrimary, "demo.html");
        assert.equal(err.info.nextPrimary, "learn-decompose.html");
        return true;
      },
    );

    assert.equal(await fse.pathExists(path.join(nodeDir, "archive", "demo.html")), false);
    assert.deepEqual(await snapshotDir(nodeDir), snapBefore, "被拒绝的归档不得改动磁盘");
    assert.deepEqual((await service.readNode(USER, "demo")).html_files, nodeBefore.html_files);
  });

  it("T-U4: allowBindingChange: true 且归档唯一页面 → 允许，nextPrimary 为 null，节点变成无页面", async () => {
    await seedNode(service, "solo", ["solo.html"]);
    const nodeDir = path.join(TEST_DIR, USER, "nodes", "solo");

    const result = await service.archiveHtmlFile(USER, "solo", "solo.html", { allowBindingChange: true });

    assert.equal(result.archived, true);
    assert.equal(result.primaryAfter, null);
    assert.equal(await findPrimaryHtmlFile(nodeDir, "solo"), null);
    const fullMap = await service.readFullMap(USER);
    assert.equal(fullMap.nodes.solo.has_html, false, "归档唯一页面后节点应变成无页面");
  });

  it("T-U5: 幂等：源不在顶层且 archive/ 已有同名 → archived:false / already-archived，磁盘零变化", async () => {
    await seedNode(service, "demo", ["demo.html", "extra.html"]);
    await service.archiveHtmlFile(USER, "demo", "extra.html");
    const nodeDir = path.join(TEST_DIR, USER, "nodes", "demo");
    const snapAfterFirst = await snapshotDir(nodeDir);

    const result = await service.archiveHtmlFile(USER, "demo", "extra.html");

    assert.equal(result.archived, false);
    assert.equal(result.skipReason, "already-archived");
    assert.deepEqual(await snapshotDir(nodeDir), snapAfterFirst, "二次执行必须零变化");
  });

  it("T-U6: archive/ 已有同名而顶层又出现同名 → 唯一化 {base}-2.html，两份内容都在", async () => {
    await seedNode(service, "demo", ["demo.html", "extra.html"]);
    await service.archiveHtmlFile(USER, "demo", "extra.html");
    // 顶层重新出现同名文件（模拟"导入/再次生成"）
    const nodeDir = path.join(TEST_DIR, USER, "nodes", "demo");
    await fse.outputFile(path.join(nodeDir, "extra.html"), "<h1>second generation</h1>");

    const result = await service.archiveHtmlFile(USER, "demo", "extra.html");

    assert.equal(result.archived, true);
    const archived = await findArchivedHtmlFiles(nodeDir);
    assert.deepEqual(archived, ["extra-2.html", "extra.html"], `实际归档清单: ${archived.join(",")}`);
    const first = await fse.readFile(path.join(nodeDir, "archive", "extra.html"), "utf-8");
    const second = await fse.readFile(path.join(nodeDir, "archive", "extra-2.html"), "utf-8");
    assert.notEqual(first, second, "两份内容都必须在，且不是同一份");
    assert.ok(second.includes("second generation"));
  });

  it("T-U7: archive/ 里的文件不参与写入目标推导（防回归）", async () => {
    await seedNode(service, "demo", ["zh.html"]);
    const nodeDir = path.join(TEST_DIR, USER, "nodes", "demo");
    await fse.outputFile(path.join(nodeDir, "archive", "aaa.html"), "<h1>archived aaa</h1>");

    const target = await resolveHtmlWriteTarget({ nodeDir, nodeId: "demo" });
    assert.equal(target.currentPrimary, "zh.html", "归档副本不得成为当前主文件（它不在顶层）");

    // 原地更新顶层页面本身不改变绑定 ⇒ 不抛
    await assert.doesNotReject(() => service.addHtmlFile(USER, "demo", "zh.html", "<h1>updated</h1>"));
  });

  it("T-U8: 归档后新增顶层页面：不变量只与顶层比较（归档副本不算竞争者）", async () => {
    // 关键构造：**没有规范名**，主页面是字母序第一的 aaa.html；把它归档后主页面变成 mmm.html。
    // 若实现误把 archive/aaa.html 当成"仍在竞争的主文件"，下面的 currentPrimary 断言就会先失败。
    await seedNode(service, "demo", ["aaa.html", "mmm.html"]);
    await service.archiveHtmlFile(USER, "demo", "aaa.html", { allowBindingChange: true });
    const nodeDir = path.join(TEST_DIR, USER, "nodes", "demo");

    assert.equal(await findPrimaryHtmlFile(nodeDir, "demo"), "mmm.html");
    const target = await resolveHtmlWriteTarget({ nodeDir, nodeId: "demo" });
    assert.equal(target.currentPrimary, "mmm.html", "归档副本不得参与展示页推导");

    // 新增一个字母序在 mmm.html 之前的顶层页面 ⇒ 真的会抢绑定 ⇒ 必须被拦
    await assert.rejects(
      () => service.addHtmlFile(USER, "demo", "bbb.html", "<h1>new</h1>"),
      (err: unknown) => err instanceof BindingChangeError,
      "归档不得让'新的抢绑定写入'被误放行",
    );
  });

  it("T-U9: 有效绑定 ≠ 派生规则时，归档备份页不得被误拒（守卫必须看真实展示页）", async () => {
    // 磁盘：aaa-extra.html（字母序第一）+ legacy-name.html；显式绑定钉在 legacy-name.html。
    // 纯派生规则会认为展示页是 aaa-extra.html，于是"归档一个备份"被误判成"换页"而拒绝。
    await seedNode(service, "demo", ["aaa-extra.html", "legacy-name.html"]);
    const nodeBefore = await service.readNode(USER, "demo");
    await service.writeNode(USER, { ...nodeBefore, primary_html_file: "legacy-name.html" });
    const full = await service.readFullMap(USER);
    assert.equal(
      full.nodes.demo.html_file,
      "legacy-name.html",
      "展示页是绑定值，不是字母序第一的 aaa-extra.html（前提校验）",
    );

    const [result] = await service.archiveHtmlFiles(USER, "demo", ["aaa-extra.html"]);

    assert.equal(result.archived, true, "归档的是备份页，展示页不受影响 ⇒ 不该拒绝");
    assert.equal(result.primaryBefore, "legacy-name.html");
    assert.equal(result.primaryAfter, "legacy-name.html");
    assert.equal((await service.readFullMap(USER)).nodes.demo.html_file, "legacy-name.html");
    assert.deepEqual((await service.readNode(USER, "demo")).html_files, ["legacy-name.html"]);
  });

  it("T-U10: 绑定有效时归档真实展示页仍被拒（守卫不得被放宽成不设防）", async () => {
    await seedNode(service, "demo", ["aaa-extra.html", "legacy-name.html"]);
    const nodeBefore = await service.readNode(USER, "demo");
    await service.writeNode(USER, { ...nodeBefore, primary_html_file: "legacy-name.html" });

    await assert.rejects(
      () => service.archiveHtmlFiles(USER, "demo", ["legacy-name.html"]),
      (err: unknown) => {
        assert.ok(err instanceof PrimaryPageArchiveError, `应抛 PrimaryPageArchiveError，实际 ${String(err)}`);
        assert.equal(err.info.currentPrimary, "legacy-name.html");
        assert.equal(err.info.nextPrimary, "aaa-extra.html", "移走绑定页后回落派生结果");
        return true;
      },
    );
    assert.deepEqual(
      (await service.readNode(USER, "demo")).html_files,
      ["aaa-extra.html", "legacy-name.html"],
      "被拒绝的归档不得改动登记清单",
    );
  });
});
