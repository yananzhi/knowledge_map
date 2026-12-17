import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeHtmlFileName } from "./path-guard.js";

/**
 * 复现并锁定 html_filename 规范化行为。
 *
 * 根因（bug）：tools.ts 旧代码用 `(args.html_filename || node_id) + ".html"` 拼文件名，
 * 当 LLM 传入的 html_filename 已带 .html 后缀（如 "stevenson-replace-sun.html"）时，
 * 会拼成 "stevenson-replace-sun.html.html"，写入磁盘 + node.json + 前端 URL，
 * 命中 pages.ts 的 ROOT_FILE_NAME_REGEX（不允许第二个点）→ 400 → 节点点不开。
 *
 * 生产现场：节点 science-stevenson-replace-sun-intro 的 html_files 记为
 * "stevenson-replace-sun.html.html"，磁盘文件也是这个名字（50KB 有内容），点开报
 * {"error":"Invalid fileName format"}。
 */
describe("normalizeHtmlFileName", () => {
  it("BUG: 去除 LLM 误带的 .html 后缀，不再产出双后缀", () => {
    // 修复后期望：带后缀输入产出单后缀合法名
    assert.equal(
      normalizeHtmlFileName("stevenson-replace-sun.html", "science-stevenson-replace-sun-intro"),
      "stevenson-replace-sun.html",
    );
  });

  it("无后缀的语义名保持原行为（追加 .html）", () => {
    assert.equal(
      normalizeHtmlFileName("fraction-exercise", "math-fraction"),
      "fraction-exercise.html",
    );
  });

  it("undefined 时 fallback 到 nodeId + .html", () => {
    assert.equal(normalizeHtmlFileName(undefined, "math-fraction"), "math-fraction.html");
  });

  it("空字符串时 fallback 到 nodeId + .html", () => {
    assert.equal(normalizeHtmlFileName("", "math-fraction"), "math-fraction.html");
  });

  it("去除路径分隔符，防路径穿越（写入阶段也安全）", () => {
    assert.equal(normalizeHtmlFileName("../secret.html", "math-fraction"), "secret.html");
    assert.equal(normalizeHtmlFileName("viz/x.html", "math-fraction"), "viz-x.html");
  });

  it("大小写不敏感地去除 .htm / .HTML 后缀", () => {
    assert.equal(normalizeHtmlFileName("WEIRD.HTM", "math-fraction"), "WEIRD.html");
    assert.equal(normalizeHtmlFileName("UPPER.HTML", "math-fraction"), "UPPER.html");
  });

  it("重复后缀 .html.html 也收敛为单后缀", () => {
    assert.equal(
      normalizeHtmlFileName("stevenson-replace-sun.html.html", "node-id"),
      "stevenson-replace-sun.html",
    );
  });

  it("非法字符（空格/中文）替换为 -，全空后 fallback 到 nodeId", () => {
    // "分数 练习.html" → 去后缀 "分数 练习" → 空格替 - → "分数-练习"
    // → 中文(非 [a-zA-Z0-9_-])替 - → "--" 折叠 "-" → 空 → fallback nodeId
    assert.equal(
      normalizeHtmlFileName("分数 练习.html", "math-fraction"),
      "math-fraction.html",
    );
    // 纯 ASCII 非法字符应被规范化保留语义
    assert.equal(
      normalizeHtmlFileName("a b.html", "math-fraction"),
      "a-b.html",
    );
  });

  it("全部非法字符被清空后 fallback 到 nodeId", () => {
    assert.equal(normalizeHtmlFileName("///", "math-fraction"), "math-fraction.html");
  });

  it("产出始终能通过 isValidHtmlFilename 校验（单文件场景）", () => {
    // 与 path-guard 的合法文件名约束保持一致
    const cases = [
      "stevenson-replace-sun.html",
      "fraction-exercise",
      undefined,
      "",
      "../secret.html",
      "viz/x.html",
      "WEIRD.HTM",
      "stevenson-replace-sun.html.html",
      "分数 练习.html",
      "///",
    ];
    for (const raw of cases) {
      const out = normalizeHtmlFileName(raw, "math-fraction");
      // 单文件场景：不应含路径分隔符，应以 .html 结尾，仅含合法字符
      assert.match(out, /^[a-zA-Z0-9_-]+\.html$/, `output "${out}" for raw="${raw}" not a valid single html filename`);
    }
  });
});
