/**
 * search-open-target.test.ts — 内容搜索"该打开哪一页"判定的表驱动单测（BE-2 的 #1~#6）。
 *
 * 这些用例锁的是一条容易被忽略的产品不变量：
 * **点了正文命中，就必须打开那条命中所在的文件**（而不是节点的显示页）。
 */
import { describe, it, expect } from "vitest";
import {
  applyConfirmResult,
  isValidRootPageFileName,
  resolveSearchOpenTarget,
  searchHitPageUrl,
  type SearchOpenDecision,
} from "./search-open-target.js";

const NODE = {
  label: "分数",
  html_file: "math-fraction.html",
  html_files: ["math-fraction.html", "zz-extra.html"],
};

describe("isValidRootPageFileName（镜像后端 ROOT_FILE_NAME_REGEX）", () => {
  it.each([
    ["math-fraction.html", true],
    ["extra.html", true],
    ["a.b.html", false], // 双后缀：含两个点 → 后端路由拒绝
    ["archive/old.html", false], // 含路径分隔符
    ["noext", false],
    ["", false],
  ])("%s → %s", (name, expected) => {
    expect(isValidRootPageFileName(name)).toBe(expected);
  });
});

describe("resolveSearchOpenTarget", () => {
  const cases: Array<[string, { node: typeof NODE | undefined; htmlFile: string }, SearchOpenDecision]> = [
    [
      "#1 命中文件在 html_files 中（非显示页）→ 直接打开命中文件（零网络）",
      { node: NODE, htmlFile: "zz-extra.html" },
      { kind: "open-hit", htmlFile: "zz-extra.html" },
    ],
    [
      "#2 命中文件恰是显示页 → 直接打开",
      { node: NODE, htmlFile: "math-fraction.html" },
      { kind: "open-hit", htmlFile: "math-fraction.html" },
    ],
    [
      "#3 不在快照里 → 交一次异步确认（不直接降级）",
      { node: NODE, htmlFile: "gone.html" },
      { kind: "confirm-hit", htmlFile: "gone.html", reason: "not-in-snapshot" },
    ],
    [
      "#3 快照缺 html_files 字段且名字合法 → 交确认（不轻易降级）",
      { node: { label: "分数" }, htmlFile: "zz-extra.html" },
      { kind: "confirm-hit", htmlFile: "zz-extra.html", reason: "unknown-snapshot" },
    ],
    [
      "#3 名字不合法（双后缀 / 含路径）→ 交确认，reason 精确到 invalid-name",
      { node: { label: "分数" }, htmlFile: "bad.name.html" },
      { kind: "confirm-hit", htmlFile: "bad.name.html", reason: "invalid-name" },
    ],
    [
      "#6 节点已从地图消失 → 不打开、提示节点不存在",
      { node: undefined, htmlFile: "zz-extra.html" },
      { kind: "no-page", requested: "zz-extra.html", nodeGone: true },
    ],
    [
      "#1b 名字不合法但历史上确实被写进了 html_files（双后缀遗留）→ 仍按在快照处理，由确认兜底",
      { node: { html_files: ["x.html.html"] }, htmlFile: "x.html.html" },
      { kind: "open-hit", htmlFile: "x.html.html" },
    ],
  ];

  it.each(cases)("%s", (_name, input, expected) => {
    expect(resolveSearchOpenTarget(input)).toEqual(expected);
  });
});

describe("applyConfirmResult（异步确认的吸收）", () => {
  const confirmDecision = { kind: "confirm-hit", htmlFile: "gone.html", reason: "not-in-snapshot" } as const;

  it("#3a 确认存在（version 非 null）→ 打开命中文件", () => {
    expect(applyConfirmResult(confirmDecision, { ok: true, version: "1-2" }, NODE)).toEqual({
      kind: "open-hit",
      htmlFile: "gone.html",
    });
  });

  it("#3b+#4 确认不存在但有显示页 → 退到显示页 + 提示（带 requested 供文案用）", () => {
    expect(applyConfirmResult(confirmDecision, { ok: true, version: null }, NODE)).toEqual({
      kind: "fallback-display",
      displayFile: "math-fraction.html",
      requested: "gone.html",
    });
  });

  it("#5 确认不存在且节点无任何页面 → 只提示", () => {
    expect(applyConfirmResult(confirmDecision, { ok: true, version: null }, { label: "分数" })).toEqual({
      kind: "no-page",
      requested: "gone.html",
      nodeGone: false,
    });
  });

  it("#3c 确认请求失败 → fail-open 打开命中文件（宁可 404，不要打开错误的页）", () => {
    expect(applyConfirmResult(confirmDecision, { ok: false, version: null }, NODE)).toEqual({
      kind: "open-hit",
      htmlFile: "gone.html",
    });
  });
});

describe("searchHitPageUrl", () => {
  it("拼出与既有前端模板一致的页面 URL", () => {
    expect(searchHitPageUrl("default", "math-fraction", "zz-extra.html")).toBe(
      "/api/pages/default/math-fraction/zz-extra.html",
    );
  });
});
