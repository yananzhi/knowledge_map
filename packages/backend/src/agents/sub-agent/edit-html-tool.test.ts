/**
 * edit-html-tool.test.ts — P2: edit_html 工厂单测（review-spec 与 generic-spec 共用）。
 *
 * 行为与老 review-spec 内联版逐字一致（同一份消息文案）；老
 * review-spec.test.ts 的守卫用例继续走薄壳端到端覆盖，本文件锁工厂本身。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { buildEditHtmlTool } from "./edit-html-tool.js";
import { removeDirWithRetry } from "../../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), ".tmp-test-edit-html-tool");
const USER = "user1";

const TEST_HTML = `<!DOCTYPE html>
<html>
<head><title>Edit Page</title></head>
<body>
<div id="anim-x"><p>old text</p></div>
</body>
</html>`;

async function setupNode(nodeId: string, nodeType: string): Promise<{ nodeDir: string; htmlPath: string; htmlFile: string }> {
  const nodeDir = path.join(TEST_DIR, USER, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  const htmlFile = `${nodeId}.html`;
  const htmlPath = path.join(nodeDir, htmlFile);
  await fse.writeFile(htmlPath, TEST_HTML);
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    id: nodeId, label: nodeId, parent: "root", children: [],
    status: "need_review", node_type: nodeType, html_files: [htmlFile],
  });
  return { nodeDir, htmlPath, htmlFile };
}

describe("buildEditHtmlTool (P2)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("结构修复精确保留 head 与文档包裹，取消后不能写入", async () => {
    const { nodeDir, htmlPath, htmlFile } = await setupNode("edit-preserve", "page:intro");
    const controller = new AbortController();
    const tool = buildEditHtmlTool({ htmlPath, nodeDir, htmlFile, nodeId: "edit-preserve", userId: USER, dataDir: TEST_DIR, preserveDocument: true, abortSignal: controller.signal, onEditApplied: () => {} });
    await tool.execute({ old_string: "old text", new_string: "new text" }, { toolCallId: "p1", messages: [] });
    const after = await fse.readFile(htmlPath, "utf8");
    assert.equal(after, TEST_HTML.replace("old text", "new text"));
    controller.abort();
    await assert.rejects(tool.execute({ old_string: "new text", new_string: "cancelled" }, { toolCallId: "p2", messages: [] }), { name: "AbortError" });
    assert.equal(await fse.readFile(htmlPath, "utf8"), after);
  });

  it("edits and persists, calls onEditApplied once", async () => {
    const { nodeDir, htmlPath, htmlFile } = await setupNode("edit-ok", "page:intro");
    let applied = 0;
    const tool = buildEditHtmlTool({
      htmlPath, nodeDir, nodeId: "edit-ok", htmlFile,
      userId: USER, dataDir: TEST_DIR, onEditApplied: () => { applied++; },
    });
    const out = await tool.execute(
      { old_string: "<p>old text</p>", new_string: "<p>new text</p>" },
      { toolCallId: "t1", messages: [] },
    );
    assert.ok(String(out).startsWith("编辑成功"), `got: ${out}`);
    assert.equal(applied, 1);
    assert.ok((await fse.readFile(htmlPath, "utf-8")).includes("new text"));
  });

  it("returns edit failure hint when old_string mismatches", async () => {
    const { nodeDir, htmlPath, htmlFile } = await setupNode("edit-miss", "page:intro");
    let applied = 0;
    const tool = buildEditHtmlTool({
      htmlPath, nodeDir, nodeId: "edit-miss", htmlFile,
      userId: USER, dataDir: TEST_DIR, onEditApplied: () => { applied++; },
    });
    const out = await tool.execute(
      { old_string: "NOT-IN-FILE", new_string: "x" },
      { toolCallId: "t1", messages: [] },
    );
    assert.ok(String(out).startsWith("编辑失败"), `got: ${out}`);
    assert.equal(applied, 0);
  });

  it("rejects overriding exam core functions on quiz nodes (方案C守卫)", async () => {
    const { nodeDir, htmlPath, htmlFile } = await setupNode("edit-quiz", "page:quiz");
    let applied = 0;
    const tool = buildEditHtmlTool({
      htmlPath, nodeDir, nodeId: "edit-quiz", htmlFile,
      userId: USER, dataDir: TEST_DIR, onEditApplied: () => { applied++; },
    });
    const out = await tool.execute(
      {
        old_string: "<p>old text</p>",
        new_string: "<p>old text</p><script>window.evaluateAnswers = function() {};</script>",
      },
      { toolCallId: "t1", messages: [] },
    );
    assert.ok(String(out).includes("编辑被拒绝"), `got: ${out}`);
    assert.ok(String(out).includes("evaluateAnswers"), `should name the function, got: ${out}`);
    assert.equal(applied, 0);
  });

  it("allows the same edit on non-quiz nodes", async () => {
    const { nodeDir, htmlPath, htmlFile } = await setupNode("edit-plain", "page:intro");
    let applied = 0;
    const tool = buildEditHtmlTool({
      htmlPath, nodeDir, nodeId: "edit-plain", htmlFile,
      userId: USER, dataDir: TEST_DIR, onEditApplied: () => { applied++; },
    });
    const out = await tool.execute(
      {
        old_string: "<p>old text</p>",
        new_string: "<p>old text</p><script>window.evaluateAnswers = function() {};</script>",
      },
      { toolCallId: "t1", messages: [] },
    );
    assert.ok(String(out).startsWith("编辑成功"), `got: ${out}`);
    assert.equal(applied, 1);
  });

  it("fail-open when node.json is corrupt (never a guard rejection)", async () => {
    const { nodeDir, htmlPath, htmlFile } = await setupNode("edit-nojson", "page:quiz");
    await fse.writeFile(path.join(nodeDir, "node.json"), "{not-json");
    let applied = 0;
    const tool = buildEditHtmlTool({
      htmlPath, nodeDir, nodeId: "edit-nojson", htmlFile,
      userId: USER, dataDir: TEST_DIR, onEditApplied: () => { applied++; },
    });
    // Override attempt: guard would reject IF it could read node.json.
    let out: unknown = null;
    let threw: unknown = null;
    try {
      out = await tool.execute(
        {
          old_string: "<p>old text</p>",
          new_string: "<p>x</p><script>window.evaluateAnswers = function() {};</script>",
        },
        { toolCallId: "t1", messages: [] },
      );
    } catch (err) {
      threw = err;
    }
    // Write path may throw on corrupt node.json (same as review-spec original);
    // the point: the guard itself must not be the thing that rejects.
    if (threw === null) {
      assert.ok(!String(out).includes("编辑被拒绝"), `guard must fail-open, got: ${out}`);
    }
    assert.equal(applied, 0);
  });
});
