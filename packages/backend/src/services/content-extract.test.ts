import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { extractSearchableText } from "./content-extract.js";

describe("content-extract: extractSearchableText", () => {
  it("strips <script> blocks including function bodies", () => {
    const html = `<html><head><title>页</title></head><body>
      <p>正文开始</p>
      <script>
        function postToHost(action, payload) { console.log("postToHost"); }
        function checkAnswers() { var correct = 0; }
      </script>
      <p>正文结束</p>
    </body></html>`;
    const { body } = extractSearchableText(html);
    assert.equal(body.includes("postToHost"), false, "body 不应含 postToHost");
    assert.equal(body.includes("checkAnswers"), false, "body 不应含 checkAnswers");
    assert.equal(body.includes("function"), false, "body 不应含 function 关键字");
    assert.equal(body.includes("正文开始"), true);
    assert.equal(body.includes("正文结束"), true);
  });

  it("BUG: strips <style> blocks so CSS selectors are not indexed as noise", () => {
    // 复现：不剥 style 时，搜 ".chopstick-air" 之类 CSS 选择器会被当成正文命中。
    // 修复后 style 必须被整体剥离，body 不含选择器名、花括号、CSS 属性。
    const html = `<html><head><title>光的折射</title></head><body>
      <style>
        #anim-chopstick { position: relative; width: 100%; }
        .chopstick-air { transform: rotate(-20deg); }
        .chopstick-water { transform: rotate(-12deg); }
      </style>
      <h1>光的折射</h1>
      <p>筷子放进水里看起来断了。</p>
    </body></html>`;
    const { body } = extractSearchableText(html);
    assert.equal(body.includes("chopstick-air"), false, "body 不应含 CSS 选择器名");
    assert.equal(body.includes("anim-chopstick"), false);
    assert.equal(body.includes("{"), false, "body 不应含 CSS 花括号");
    assert.equal(body.includes("}"), false);
    assert.equal(body.includes("rotate"), false, "body 不应含 CSS 属性值");
    assert.equal(body.includes("筷子放进水里看起来断了"), true);
  });

  it("extracts <title> into title field", () => {
    const html = `<!DOCTYPE html><html><head><title>古诗介绍</title></head><body><p>x</p></body></html>`;
    const { title } = extractSearchableText(html);
    assert.equal(title, "古诗介绍");
  });

  it("extracts <h1>~<h3> headings", () => {
    const html = `<html><body>
      <h1>第一章</h1><h2>第一节</h2><h3>小节</h3>
      <p>正文</p>
      <h4>四号标题不收录</h4>
    </body></html>`;
    const { headings } = extractSearchableText(html);
    assert.equal(headings.includes("第一章"), true);
    assert.equal(headings.includes("第一节"), true);
    assert.equal(headings.includes("小节"), true);
    assert.equal(headings.includes("四号标题不收录"), false, "h4+ 不收录进 headings");
  });

  it("strips LaTeX inline ($...$) and display ($$...$$) formulas", () => {
    const html = `<html><body>
      <p>二分之一是 $\\frac{1}{2}$，能量公式是 $$E=mc^2$$。</p>
    </body></html>`;
    const { body } = extractSearchableText(html);
    assert.equal(body.includes("frac"), false, "body 不应含 LaTeX 源码 frac");
    assert.equal(body.includes("mc^2"), false);
    assert.equal(body.includes("$"), false, "body 不应残留 $ 符号");
    assert.equal(body.includes("二分之一是"), true, "正文非公式部分保留");
    assert.equal(body.includes("能量公式是"), true);
  });

  it("collapses consecutive whitespace in body", () => {
    const html = `<html><body>
      <p>第一段</p>
      <p>第二段</p>
    </body></html>`;
    const { body } = extractSearchableText(html);
    assert.equal(/\s{2,}/.test(body), false, "body 不应有连续 2+ 空白");
  });

  it("handles real fixture HTML (no CSS noise, non-empty title/body)", () => {
    const fixture = path.join(
      process.cwd(),
      "data-test/02-create-fraction-node/case-02-create-fraction-node/nodes/math-fraction/math-fraction.html",
    );
    if (!fs.existsSync(fixture)) {
      // fixture 不一定在测试环境存在，跳过而非失败
      return;
    }
    const html = fs.readFileSync(fixture, "utf-8");
    const { title, body } = extractSearchableText(html);
    assert.ok(title.length > 0, "title 非空");
    assert.ok(body.length > 0, "body 非空");
    // 真实 HTML 一定有 style 块，body 不应残留 CSS 花括号
    assert.equal(body.includes("{"), false, "真实 fixture 剥 style 后无花括号");
    assert.equal(body.includes("function"), false, "真实 fixture 剥 script 后无 function");
  });

  it("handles empty / no-head HTML gracefully", () => {
    const { title, headings, body } = extractSearchableText("");
    assert.equal(title, "");
    assert.equal(headings, "");
    assert.equal(body, "");
  });

  it("extracts title and headings from HTML with attributes on tags", () => {
    // script/style 标签可能带属性（type/src/onload），确保正则覆盖
    const html = `<html><head>
      <title>带属性</title>
      <script type="text/javascript" src="x.js"></script>
      <style type="text/css">.a { color: red; }</style>
      <h2 class="section">带类标题</h2>
      <p>正文</p>
    </head></html>`;
    const { title, headings, body } = extractSearchableText(html);
    assert.equal(title, "带属性");
    assert.equal(headings.includes("带类标题"), true);
    assert.equal(body.includes("color"), false, "带属性的 style 也要剥掉");
    assert.equal(body.includes("正文"), true);
  });
});
