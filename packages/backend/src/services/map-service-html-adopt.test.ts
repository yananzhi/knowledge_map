/**
 * 数据层不变量：`adoptHtmlFiles` 认领孤儿页时**永不改变用户看到的页面**。
 *
 * 这是 A4 无损修复分支的地基：孤儿页最常见的成因是"该登记没登记"，不是"废弃副本"，
 * 所以默认动作必须是可逆的"登记"，而不是有损的"归档"。任何越界改变展示页的路径
 * （显式 setPrimary 到别的页 / 未来规则分歧）都必须抛错并回滚。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "./map-service.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { PageAdoptError } from "./map/html-adopt.js";

const TEST_DIR = path.join(process.cwd(), "data-test-map-html-adopt");
const USER = "user1";
const subjects = [{ id: "math", label: "数学" }];

/** 建节点：`registered` 写进 node.json，`diskFiles` 落到磁盘顶层。 */
async function seedNode(
  service: MapService,
  nodeId: string,
  registered: string[],
  diskFiles: string[],
): Promise<void> {
  await service.addNode(USER, "math", {
    id: nodeId,
    label: nodeId,
    parent: "math",
    status: "unvisited",
    children: [],
    relations: [],
    level: "general",
    tags: [],
    html_files: [...registered],
  });
  const dir = path.join(TEST_DIR, USER, "nodes", nodeId);
  await fse.ensureDir(dir);
  for (const f of diskFiles) {
    await fse.outputFile(path.join(dir, f), `<h1>${f}</h1>`);
  }
}

describe("MapService.adoptHtmlFiles", () => {
  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
    await service.initUser(USER, subjects);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("认领展示页孤儿 ⇒ 登记进 html_files 且把绑定显式写成它（展示页不变）", async () => {
    await seedNode(service, "demo", [], ["weird.html"]);
    const before = await service.readFullMap(USER);
    assert.equal(before.nodes.demo.html_file, "weird.html", "认领前：派生规则已在展示这个孤儿页");

    const result = await service.adoptHtmlFiles(USER, "demo", ["weird.html"]);

    assert.deepEqual(result.filenames, ["weird.html"]);
    assert.equal(result.bindingWritten, true, "无有效绑定 ⇒ auto 写绑定");
    assert.deepEqual(result.htmlFiles, ["weird.html"]);
    assert.equal(result.primaryBefore, "weird.html");
    assert.equal(result.primaryAfter, "weird.html", "认领永不换页");

    const node = await service.readNode(USER, "demo");
    assert.deepEqual(node.html_files, ["weird.html"]);
    assert.equal(node.primary_html_file, "weird.html");
    const after = await service.readFullMap(USER);
    assert.equal(after.nodes.demo.html_file, "weird.html");
  });

  it("登记为空 + 磁盘多页 ⇒ 全部认领，展示页仍是派生结果（不换页）", async () => {
    await seedNode(service, "demo", [], ["bbb.html", "aaa.html"]);
    const before = await service.readFullMap(USER);
    const displayBefore = before.nodes.demo.html_file;

    const result = await service.adoptHtmlFiles(USER, "demo", ["bbb.html", "aaa.html"]);

    assert.deepEqual(result.filenames, ["aaa.html", "bbb.html"], "认领清单去重 + 排序（确定性）");
    assert.deepEqual(result.htmlFiles, ["aaa.html", "bbb.html"]);
    assert.equal(result.primaryAfter, displayBefore, "认领永不换页");
  });

  it("已有有效绑定时认领排序更靠前的备份页 ⇒ 绑定与展示页都不动", async () => {
    // 磁盘：aaa-extra.html（字母序第一）是孤儿；展示页由显式绑定钉在 legacy-name.html
    await seedNode(service, "demo", ["legacy-name.html"], ["aaa-extra.html", "legacy-name.html"]);
    const node = await service.readNode(USER, "demo");
    await service.writeNode(USER, { ...node, primary_html_file: "legacy-name.html" });

    const result = await service.adoptHtmlFiles(USER, "demo", ["aaa-extra.html"]);

    assert.equal(result.bindingWritten, false, "已有有效绑定 ⇒ 认领第二页不改绑定");
    assert.deepEqual(result.htmlFiles, ["legacy-name.html", "aaa-extra.html"], "只追加，不重排既有登记");
    const after = await service.readNode(USER, "demo");
    assert.equal(after.primary_html_file, "legacy-name.html");
    const full = await service.readFullMap(USER);
    assert.equal(full.nodes.demo.html_file, "legacy-name.html", "认领后展示页仍是绑定值");
  });

  it("setPrimary=true 但展示页不在认领清单里 ⇒ 拒绝，且一个字节都没动", async () => {
    await seedNode(service, "demo", ["legacy-name.html"], ["aaa-extra.html", "legacy-name.html"]);
    const node = await service.readNode(USER, "demo");
    await service.writeNode(USER, { ...node, primary_html_file: "legacy-name.html" });

    await assert.rejects(
      () => service.adoptHtmlFiles(USER, "demo", ["aaa-extra.html"], { setPrimary: true }),
      (err: unknown) => {
        assert.ok(err instanceof PageAdoptError);
        assert.equal(err.info.reason, "primary-not-adopted");
        return true;
      },
    );
    const after = await service.readNode(USER, "demo");
    assert.deepEqual(after.html_files, ["legacy-name.html"], "拒绝后登记清单不变");
  });

  it("已登记的页不是孤儿 ⇒ 拒绝 already-registered", async () => {
    await seedNode(service, "demo", ["demo.html"], ["demo.html", "demo-bak.html"]);
    await assert.rejects(
      () => service.adoptHtmlFiles(USER, "demo", ["demo.html"]),
      (err: unknown) => {
        assert.ok(err instanceof PageAdoptError);
        assert.equal(err.info.reason, "already-registered");
        return true;
      },
    );
  });

  it("文件不在磁盘 ⇒ 拒绝 source-missing", async () => {
    await seedNode(service, "demo", ["demo.html"], ["demo.html"]);
    await assert.rejects(
      () => service.adoptHtmlFiles(USER, "demo", ["ghost.html"]),
      (err: unknown) => {
        assert.ok(err instanceof PageAdoptError);
        assert.equal(err.info.reason, "source-missing");
        return true;
      },
    );
  });

  it("文件名非法（双后缀，路由会 400）⇒ 拒绝 unreachable-name", async () => {
    await seedNode(service, "demo", [], ["x.html.html"]);
    await assert.rejects(
      () => service.adoptHtmlFiles(USER, "demo", ["x.html.html"]),
      (err: unknown) => {
        assert.ok(err instanceof PageAdoptError);
        assert.equal(err.info.reason, "unreachable-name");
        return true;
      },
    );
  });

  it("全有或全无：清单里混一个坏文件 ⇒ 整批拒绝，好文件也不登记", async () => {
    await seedNode(service, "demo", [], ["good.html"]);
    await assert.rejects(
      () => service.adoptHtmlFiles(USER, "demo", ["good.html", "ghost.html"]),
      (err: unknown) => {
        assert.ok(err instanceof PageAdoptError);
        assert.equal(err.info.filename, "ghost.html");
        return true;
      },
    );
    const after = await service.readNode(USER, "demo");
    assert.deepEqual(after.html_files, [], "不允许出现只登记一半的中间态");
  });
});
