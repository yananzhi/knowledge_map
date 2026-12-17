/**
 * selfcheck/probes/a4-orphan-pages.test.ts — A4 探针单测（纯读，不断言写盘）。
 *
 * 语义断言（用户拍板：有工具项单测看输出语义 + toolHint 参数形状）：
 *  - 归档类：节点已有登记页，多余文件是副本 ⇒ archive_page + filenames；
 *  - 认领类：孤儿**就是展示页**，或整个节点零登记 ⇒ adopt_page + setPrimary；
 *  - 混合：两种身份同时存在 ⇒ **分成两条 finding**（一条 toolHint 不能混装两种语义）；
 *  - 人工类：展示页文件名非法（路由 400）⇒ 无 toolHint + manualGuide；
 *  - 干净节点：0 条；
 *  - 合并产物节点：归档分支 fixability=B 且 detail 含人工判断提示。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "../../map-service.js";
import { removeDirWithRetry } from "../../../_test-utils.js";
import { validateFinding } from "../registry.js";
import { runA4Probe } from "./a4-orphan-pages.js";

const TEST_DIR = path.join(process.cwd(), "data-test-selfcheck-a4");
const USER = "user1";
const subjects = [{ id: "math", label: "数学" }];

async function seedNode(service: MapService, nodeId: string, registered: string[], diskFiles: string[]): Promise<void> {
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

describe("A4 孤儿页探针", () => {
  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
    await service.initUser(USER, subjects);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("磁盘多余页 ⇒ 1 条 finding，toolHint 参数完整", async () => {
    await seedNode(service, "demo", ["demo.html"], ["demo.html", "demo-bak.html"]);
    const findings = await runA4Probe({ dataDir: TEST_DIR, userId: USER });
    assert.equal(findings.length, 1);
    const [f] = findings;
    assert.equal(f.checkId, "A4");
    assert.equal(f.level, "warn");
    assert.ok(f.detail.includes("demo-bak.html"));
    assert.ok(f.detail.includes("/api/pages/user1/demo/demo-bak.html"));
    assert.deepEqual(validateFinding(f), []);
    assert.equal(f.fix?.fixability, "A");
    assert.equal(f.fix?.toolHint?.tool, "archive_page");
    assert.deepEqual(f.fix?.toolHint?.args, { nodeId: "demo", filenames: ["demo-bak.html"] });
    assert.equal(f.fix?.recheck.probe, "A4");
  });

  it("干净节点 ⇒ 0 条", async () => {
    await seedNode(service, "clean", ["clean.html"], ["clean.html"]);
    const findings = await runA4Probe({ dataDir: TEST_DIR, userId: USER });
    assert.equal(findings.length, 0);
  });

  it("合并产物节点 ⇒ fixability=B 且提示人工判断", async () => {
    await seedNode(service, "analogy-thinking", ["analogy-thinking.html"], [
      "analogy-thinking.html",
      "extra-content.html",
    ]);
    const findings = await runA4Probe({ dataDir: TEST_DIR, userId: USER });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].fix?.fixability, "B");
    assert.ok(findings[0].detail.includes("合并产物"));
    assert.deepEqual(validateFinding(findings[0]), []);
  });

  it("登记为空 ⇒ 认领类（整节点待纳管），toolHint 指向 adopt_page 且显式写绑定", async () => {
    await seedNode(service, "demo", [], ["weird.html"]);
    const findings = await runA4Probe({ dataDir: TEST_DIR, userId: USER });
    assert.equal(findings.length, 1);
    const [f] = findings;
    assert.ok(f.title.includes("认领"), `标题应点明认领分支，实际：${f.title}`);
    assert.ok(f.detail.includes("登记环节整个没落地"), `实际：${f.detail}`);
    assert.equal(f.fix?.fixability, "A", "认领无损 ⇒ A 类");
    assert.equal(f.fix?.toolHint?.tool, "adopt_page");
    assert.deepEqual(f.fix?.toolHint?.args, { nodeId: "demo", filenames: ["weird.html"], setPrimary: true });
    assert.deepEqual(validateFinding(f), []);
  });

  it("展示页孤儿 + 备份同时存在 ⇒ 分成两条 finding（互不混装）", async () => {
    // 磁盘：aaa.html（字母序第一 ⇒ 派生展示页，却是孤儿）+ mmm-bak.html（备份）+ zzz.html（已登记）
    await seedNode(service, "demo", ["zzz.html"], ["aaa.html", "mmm-bak.html", "zzz.html"]);
    const findings = await runA4Probe({ dataDir: TEST_DIR, userId: USER });
    assert.equal(findings.length, 2, "一条 toolHint 只能装一种语义");
    const adopt = findings.find((f) => f.fix?.toolHint?.tool === "adopt_page");
    const archive = findings.find((f) => f.fix?.toolHint?.tool === "archive_page");
    assert.ok(adopt, "展示页孤儿必须走认领（归档会被守卫拒绝）");
    assert.ok(archive, "备份必须走归档");
    assert.deepEqual(adopt?.fix?.toolHint?.args, { nodeId: "demo", filenames: ["aaa.html"], setPrimary: true });
    assert.deepEqual(archive?.fix?.toolHint?.args, { nodeId: "demo", filenames: ["mmm-bak.html"] });
    assert.deepEqual(validateFinding(adopt!), []);
    assert.deepEqual(validateFinding(archive!), []);
  });

  it("展示页文件名非法 ⇒ 人工类：无 toolHint，有 manualGuide", async () => {
    await seedNode(service, "demo", [], ["x.html.html"]);
    const findings = await runA4Probe({ dataDir: TEST_DIR, userId: USER });
    assert.equal(findings.length, 1);
    const [f] = findings;
    assert.equal(f.fix?.fixability, "B");
    assert.equal(f.fix?.toolHint, undefined, "认领进来也打不开 ⇒ 不给工具");
    assert.ok((f.fix?.manualGuide ?? "").length >= 10);
    assert.ok(f.detail.includes("400"), `实际：${f.detail}`);
    assert.equal(f.evidence.route, undefined, "非法名字没有可用路由，不该给出会 400 的链接");
    assert.deepEqual(validateFinding(f), []);
  });

  it("非展示页的非法文件名 ⇒ 归入归档类（打不开的残留）", async () => {
    await seedNode(service, "demo", ["demo.html"], ["demo.html", "x.html.html"]);
    const findings = await runA4Probe({ dataDir: TEST_DIR, userId: USER });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].fix?.toolHint?.tool, "archive_page");
    assert.deepEqual(findings[0].fix?.toolHint?.args, { nodeId: "demo", filenames: ["x.html.html"] });
    assert.deepEqual(validateFinding(findings[0]), []);
  });

  it("零页面节点（磁盘无 html）⇒ 不报", async () => {
    await seedNode(service, "empty", [], []);
    const findings = await runA4Probe({ dataDir: TEST_DIR, userId: USER });
    assert.equal(findings.length, 0);
  });
});
