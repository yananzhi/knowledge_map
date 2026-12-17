import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { readHtmlBodyFromDisk } from "./html-io.js";
import { readHtmlRange, searchInHtml } from "./html-search.js";

const TEST_DIR = path.join(process.cwd(), "data-test-html-io");

describe("P0-4 读写保真：body 抽取不 trim", () => {
  beforeEach(async () => {
    await fse.ensureDir(TEST_DIR);
  });

  afterEach(async () => {
    await fse.remove(TEST_DIR);
  });

  it("首尾空白原样保留（行号与盘上字节对齐）", async () => {
    const p = path.join(TEST_DIR, "a.html");
    // body 内首尾各有一个空行 + 缩进：trim 会吃掉它们并让第 1 行前移
    await fse.writeFile(p, "<html><body>\n  <p>a</p>\n</body></html>", "utf-8");
    const body = await readHtmlBodyFromDisk(p);
    assert.equal(body, "\n  <p>a</p>\n");
  });

  it("去 trim 后 read 行号含空行（模型看到的即盘上的）", async () => {
    const p = path.join(TEST_DIR, "b.html");
    await fse.writeFile(p, "<html><body>\n  <p>a</p>\n  <p>b</p>\n</body></html>", "utf-8");
    const body = await readHtmlBodyFromDisk(p);
    const r = readHtmlRange(body, 1, 2);
    // body 第 1 行是空行（盘上字节），第 2 行才是 <p>a</p>
    assert.equal(r.startLine, 1);
    assert.ok(r.lines.includes("<p>a</p>"));
  });

  it("search 在保真 body 上的行号与 read 一致（同函数自洽）", async () => {
    const p = path.join(TEST_DIR, "c.html");
    await fse.writeFile(p, "<html><body>\n<p>TARGET</p>\n</body></html>", "utf-8");
    const body = await readHtmlBodyFromDisk(p);
    const s = searchInHtml(body, "TARGET");
    assert.equal(s.totalMatches, 1);
    const line = s.allMatchLineNums[0];
    const r = readHtmlRange(body, line, line);
    assert.ok(r.lines.includes("TARGET"));
  });

  it("无 body 标签时原样返回全文", async () => {
    const p = path.join(TEST_DIR, "d.html");
    await fse.writeFile(p, "<p>raw</p>", "utf-8");
    assert.equal(await readHtmlBodyFromDisk(p), "<p>raw</p>");
  });
});
