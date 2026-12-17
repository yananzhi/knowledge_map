/**
 * 数据层不变量：`addHtmlFile` 不得在未显式声明时改变"用户看到的页面"。
 *
 * 这是 §11 的兜底——工具层 guard 只覆盖 agent 路径，而 `html_files` 的生产写入路径
 * 还有 ZIP 导入、单页导入路由、摸底卷自动建页、合并等（§10.2 共 9 处）。
 * 不变量落在 `addHtmlFile` 上，任何调用方都必须显式声明 `allowBindingChange`。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "./map-service.js";
import { BindingChangeError } from "./map/html-target.js";
import { findPrimaryHtmlFile } from "./map/html-files.js";

const TEST_DIR = path.join(process.cwd(), "data-test-map-html-binding");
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

describe("readFullMap：显式绑定 primary_html_file 优先（V14）", () => {
  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
    await service.initUser(USER, subjects);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("html_file 取绑定值，即使磁盘上存在排序更靠前（/规范名）的文件", async () => {
    // 磁盘：aaa-extra.html（字母序第一）+ legacy-name.html；显式绑定到 legacy-name.html
    await seedNode(service, "demo", ["aaa-extra.html", "legacy-name.html"]);
    const node = await service.readNode(USER, "demo");
    await service.writeNode(USER, { ...node, primary_html_file: "legacy-name.html" });

    const full = await service.readFullMap(USER);

    assert.equal(
      full.nodes.demo.html_file,
      "legacy-name.html",
      "绑定值必须胜过派生规则（否则显式绑定形同虚设）",
    );
  });

  it("绑定指向不存在的文件 ⇒ 回落派生规则且不抛错（用户仍能打开节点）", async () => {
    await seedNode(service, "demo", ["bbb.html"]);
    const node = await service.readNode(USER, "demo");
    await service.writeNode(USER, { ...node, primary_html_file: "gone.html" });

    const full = await service.readFullMap(USER);

    assert.equal(full.nodes.demo.html_file, "bbb.html", "失效绑定应回落派生结果");
  });

  it("未绑定（null）⇒ 回落派生规则（与 V13 行为一致，零行为变化）", async () => {
    await seedNode(service, "demo", ["aaa-extra.html", "demo.html"]);
    const full = await service.readFullMap(USER);
    assert.equal(full.nodes.demo.html_file, "demo.html", "规范名优先");
  });
});

describe("MapService.addHtmlFile 绑定不变不变量", () => {
  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
    await service.initUser(USER, subjects);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("BUG: 写入规范名会把用户页面从非规范名切换走 → 抛 BindingChangeError 且不落盘", async () => {
    await seedNode(service, "learn-decompose", ["learn-decompose-source.html"]);

    await assert.rejects(
      () => service.addHtmlFile(USER, "learn-decompose", "learn-decompose.html", "<h1>new</h1>"),
      (err: unknown) => {
        assert.ok(err instanceof BindingChangeError, `应抛 BindingChangeError，实际: ${String(err)}`);
        assert.equal(err.info.before, "learn-decompose-source.html");
        assert.equal(err.info.after, "learn-decompose.html");
        return true;
      },
    );

    const nodeDir = path.join(TEST_DIR, USER, "nodes", "learn-decompose");
    assert.equal(
      await fse.pathExists(path.join(nodeDir, "learn-decompose.html")),
      false,
      "被拒绝的写入不得留下半个文件",
    );
    assert.equal(await findPrimaryHtmlFile(nodeDir, "learn-decompose"), "learn-decompose-source.html");
    const node = await service.readNode(USER, "learn-decompose");
    assert.deepEqual(node.html_files, ["learn-decompose-source.html"]);
  });

  it("BUG: 新增一个字母序更靠前的页面同样会切换用户页面 → 同样被拒（全量判定）", async () => {
    await seedNode(service, "math-fraction", ["fraction-intro.html"]);

    await assert.rejects(
      () => service.addHtmlFile(USER, "math-fraction", "fraction-exercise.html", "<h1>x</h1>"),
      (err: unknown) => err instanceof BindingChangeError,
    );
    const nodeDir = path.join(TEST_DIR, USER, "nodes", "math-fraction");
    assert.equal(await fse.pathExists(path.join(nodeDir, "fraction-exercise.html")), false);
  });

  it("显式 allowBindingChange: true → 落盘并登记 html_files", async () => {
    await seedNode(service, "learn-decompose", ["learn-decompose-source.html"]);

    await service.addHtmlFile(USER, "learn-decompose", "learn-decompose.html", "<h1>new</h1>", {
      allowBindingChange: true,
    });

    const nodeDir = path.join(TEST_DIR, USER, "nodes", "learn-decompose");
    assert.equal(await fse.pathExists(path.join(nodeDir, "learn-decompose.html")), true);
    const node = await service.readNode(USER, "learn-decompose");
    assert.ok(node.html_files.includes("learn-decompose.html"));
    assert.equal(await findPrimaryHtmlFile(nodeDir, "learn-decompose"), "learn-decompose.html");
  });

  it("写当前主文件（原地更新）→ 放行，不需要声明", async () => {
    await seedNode(service, "learn-decompose", ["learn-decompose-source.html"]);
    await service.addHtmlFile(USER, "learn-decompose", "learn-decompose-source.html", "<h1>updated</h1>");
    const nodeDir = path.join(TEST_DIR, USER, "nodes", "learn-decompose");
    const content = await fse.readFile(path.join(nodeDir, "learn-decompose-source.html"), "utf-8");
    assert.ok(content.includes("updated"));
  });

  it("首次建页（节点无页面）→ 放行，不需要声明", async () => {
    await seedNode(service, "fresh-node", []);
    await service.addHtmlFile(USER, "fresh-node", "fresh-node.html", "<h1>first</h1>");
    const node = await service.readNode(USER, "fresh-node");
    assert.deepEqual(node.html_files, ["fresh-node.html"]);
  });

  it("写已存在的非主页面（绑定不变）→ 放行", async () => {
    await seedNode(service, "math-fraction", ["math-fraction.html", "extra.html"]);
    await service.addHtmlFile(USER, "math-fraction", "extra.html", "<h1>edited extra</h1>");
    const nodeDir = path.join(TEST_DIR, USER, "nodes", "math-fraction");
    assert.equal(await findPrimaryHtmlFile(nodeDir, "math-fraction"), "math-fraction.html");
    const content = await fse.readFile(path.join(nodeDir, "extra.html"), "utf-8");
    assert.ok(content.includes("edited extra"));
  });
});

describe("MapService.addHtmlFiles（多文件一次写入）", () => {
  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
    await service.initUser(USER, subjects);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("显式登记本次写入的文件名，不重扫目录（目录里的孤儿页不升格）", async () => {
    await seedNode(service, "src-merged", []);
    // 目录里的历史孤儿页：不在 node.json 的 html_files 里，只是磁盘残留
    await fse.outputFile(
      path.join(TEST_DIR, USER, "nodes", "src-merged", "stray-orphan.html"),
      "<h1>stray</h1>",
    );

    await service.addHtmlFiles(
      USER,
      "src-merged",
      [
        { filename: "intro-a.html", content: "<h1>A</h1>" },
        { filename: "intro-b.html", content: "<h1>B</h1>" },
      ],
      { allowBindingChange: true },
    );

    const node = await service.readNode(USER, "src-merged");
    assert.deepEqual([...node.html_files].sort(), ["intro-a.html", "intro-b.html"]);
    const nodeDir = path.join(TEST_DIR, USER, "nodes", "src-merged");
    assert.equal(await fse.pathExists(path.join(nodeDir, "intro-a.html")), true);
    assert.equal(await fse.pathExists(path.join(nodeDir, "intro-b.html")), true);
  });

  it("未声明 allowBindingChange 且会切换页面 → 抛 BindingChangeError，且整批都不落盘", async () => {
    await seedNode(service, "math-fraction", ["fraction-intro.html"]);

    await assert.rejects(
      () =>
        service.addHtmlFiles(USER, "math-fraction", [
          { filename: "zzz-safe.html", content: "<h1>safe</h1>" },
          { filename: "aaa-steal.html", content: "<h1>steal</h1>" },
        ]),
      (err: unknown) => err instanceof BindingChangeError,
    );

    const nodeDir = path.join(TEST_DIR, USER, "nodes", "math-fraction");
    assert.equal(await fse.pathExists(path.join(nodeDir, "aaa-steal.html")), false);
    assert.equal(await fse.pathExists(path.join(nodeDir, "zzz-safe.html")), false);
  });

  it("支持 Buffer 内容（合并时的字节级复制）", async () => {
    await seedNode(service, "src-merged", []);
    await service.addHtmlFiles(USER, "src-merged", [
      { filename: "copied.html", content: Buffer.from("<h1>bytes</h1>", "utf-8") },
    ]);
    const content = await fse.readFile(
      path.join(TEST_DIR, USER, "nodes", "src-merged", "copied.html"),
      "utf-8",
    );
    assert.ok(content.includes("bytes"));
  });
});
