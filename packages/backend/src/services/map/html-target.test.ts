import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import { findPrimaryHtmlFile } from "./html-files.js";
import { BindingChangeError, resolveHtmlWriteTarget } from "./html-target.js";

const TEST_DIR = path.join(process.cwd(), "data-test-html-target");
const NODE_ID = "demo-node";
const NODE_DIR = path.join(TEST_DIR, "user1", "nodes", NODE_ID);

interface MatrixRow {
  /** 用例名 */
  name: string;
  /** 节点目录里已有的 html（模拟磁盘） */
  diskFiles: string[];
  /** 工具参数 html_filename（undefined = 未传） */
  htmlFilename?: string;
  expect: {
    filename: string;
    isNewFile: boolean;
    currentPrimary: string | null;
    nextPrimary: string | null;
    bindingChanges: boolean;
  };
}

/**
 * §6.2 判定矩阵（含全量判定补上的"字母序抢绑定"一行）。
 *
 * 关键：派生主文件的规则是「{nodeId}.html 优先，否则字母序第一」，
 * 所以有**两条**会改变用户所见页面的路径：
 *   ① 写规范名（事故路径）
 *   ② 写一个排序在现有主文件之前的新名字（文档 §6.2 表格第 7 行曾误判为"绑定不变"）
 */
const MATRIX: MatrixRow[] = [
  {
    name: "1) 无页面 + 未传名 → 落规范名（首次建页，不算改变）",
    diskFiles: [],
    expect: {
      filename: "demo-node.html",
      isNewFile: true,
      currentPrimary: null,
      nextPrimary: "demo-node.html",
      bindingChanges: false,
    },
  },
  {
    name: "2) 无页面 + 传名 → 落该名（首次建页，不算改变）",
    diskFiles: [],
    htmlFilename: "custom-intro",
    expect: {
      filename: "custom-intro.html",
      isNewFile: true,
      currentPrimary: null,
      nextPrimary: "custom-intro.html",
      bindingChanges: false,
    },
  },
  {
    name: "3) 规范名页面 + 未传名 → 原地覆盖",
    diskFiles: ["demo-node.html"],
    expect: {
      filename: "demo-node.html",
      isNewFile: false,
      currentPrimary: "demo-node.html",
      nextPrimary: "demo-node.html",
      bindingChanges: false,
    },
  },
  {
    name: "4) 规范名页面 + 传已存在的非主页面名 → 编辑那一页，绑定不变",
    diskFiles: ["demo-node.html", "extra-page.html"],
    htmlFilename: "extra-page",
    expect: {
      filename: "extra-page.html",
      isNewFile: false,
      currentPrimary: "demo-node.html",
      nextPrimary: "demo-node.html",
      bindingChanges: false,
    },
  },
  {
    name: "5) 非规范名页面 + 未传名 → 复用当前主文件（本 bug 的根治点，不新增文件）",
    diskFiles: ["learn-decompose.html"],
    expect: {
      filename: "learn-decompose.html",
      isNewFile: false,
      currentPrimary: "learn-decompose.html",
      nextPrimary: "learn-decompose.html",
      bindingChanges: false,
    },
  },
  {
    name: "5b) 非规范名页面 + 显式传当前主文件名 → 原地更新，绑定不变",
    diskFiles: ["learn-decompose.html"],
    htmlFilename: "learn-decompose",
    expect: {
      filename: "learn-decompose.html",
      isNewFile: false,
      currentPrimary: "learn-decompose.html",
      nextPrimary: "learn-decompose.html",
      bindingChanges: false,
    },
  },
  {
    name: "5c) 非规范名页面 + 显式传空串 → 等同未传（复用主文件）",
    diskFiles: ["learn-decompose.html"],
    htmlFilename: "",
    expect: {
      filename: "learn-decompose.html",
      isNewFile: false,
      currentPrimary: "learn-decompose.html",
      nextPrimary: "learn-decompose.html",
      bindingChanges: false,
    },
  },
  {
    name: "6) 非规范名页面 + 显式写规范名 → 抢绑定的原始事故路径 ⚠️",
    diskFiles: ["learn-decompose.html"],
    htmlFilename: "demo-node",
    expect: {
      filename: "demo-node.html",
      isNewFile: true,
      currentPrimary: "learn-decompose.html",
      nextPrimary: "demo-node.html",
      bindingChanges: true,
    },
  },
  {
    name: "7) 非规范名页面 + 显式新名（排序在后）→ 新增孤儿页，绑定不变",
    diskFiles: ["learn-decompose.html"],
    htmlFilename: "zzz-extra",
    expect: {
      filename: "zzz-extra.html",
      isNewFile: true,
      currentPrimary: "learn-decompose.html",
      nextPrimary: "learn-decompose.html",
      bindingChanges: false,
    },
  },
  {
    name: "8) 非规范名页面 + 显式新名（排序在前）→ 同样抢绑定 ⚠️（全量判定补的这一行）",
    diskFiles: ["fraction-intro.html"],
    htmlFilename: "fraction-exercise",
    expect: {
      filename: "fraction-exercise.html",
      isNewFile: true,
      currentPrimary: "fraction-intro.html",
      nextPrimary: "fraction-exercise.html",
      bindingChanges: true,
    },
  },
  {
    name: "9) 多文件无规范名 + 显式新名插在中间 → 绑定不变（主文件仍是字母序第一）",
    diskFiles: ["a.html", "c.html"],
    htmlFilename: "b",
    expect: {
      filename: "b.html",
      isNewFile: true,
      currentPrimary: "a.html",
      nextPrimary: "a.html",
      bindingChanges: false,
    },
  },
  {
    name: "10) 多文件无规范名 + 显式新名插到最前 → 抢绑定 ⚠️",
    diskFiles: ["b.html", "c.html"],
    htmlFilename: "a",
    expect: {
      filename: "a.html",
      isNewFile: true,
      currentPrimary: "b.html",
      nextPrimary: "a.html",
      bindingChanges: true,
    },
  },
  {
    name: "11) 显式名带 .html 后缀 / 大小写混写 → 归一化后再判定",
    diskFiles: ["learn-decompose.html"],
    htmlFilename: "Intro.HTML",
    // normalizeHtmlFileName 只去后缀/去非法字符，不改变大小写（见 path-guard.test）
    expect: {
      filename: "Intro.html",
      isNewFile: true,
      currentPrimary: "learn-decompose.html",
      nextPrimary: "Intro.html",
      bindingChanges: true,
    },
  },
  {
    name: "12) 规范名页面 + 显式传同名规范名 → 原地覆盖",
    diskFiles: ["demo-node.html", "learn-decompose.html"],
    htmlFilename: "demo-node.html",
    expect: {
      filename: "demo-node.html",
      isNewFile: false,
      currentPrimary: "demo-node.html",
      nextPrimary: "demo-node.html",
      bindingChanges: false,
    },
  },
];

describe("resolveHtmlWriteTarget（页面写入目标单一事实来源）", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(NODE_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  for (const row of MATRIX) {
    it(row.name, async () => {
      for (const f of row.diskFiles) {
        await fse.outputFile(path.join(NODE_DIR, f), `<h1>${f}</h1>`);
      }

      const target = await resolveHtmlWriteTarget({
        nodeDir: NODE_DIR,
        nodeId: NODE_ID,
        htmlFilename: row.htmlFilename,
      });

      assert.deepEqual(
        {
          filename: target.filename,
          isNewFile: target.isNewFile,
          currentPrimary: target.currentPrimary,
          nextPrimary: target.nextPrimary,
          bindingChanges: target.bindingChanges,
        },
        row.expect,
      );
    });
  }

  it("currentPrimary 与读侧 findPrimaryHtmlFile 恒等（写读同源）", async () => {
    await fse.outputFile(path.join(NODE_DIR, "learn-decompose.html"), "<h1>x</h1>");
    await fse.outputFile(path.join(NODE_DIR, "aaa-extra.html"), "<h1>y</h1>");
    const target = await resolveHtmlWriteTarget({ nodeDir: NODE_DIR, nodeId: NODE_ID });
    assert.equal(target.currentPrimary, await findPrimaryHtmlFile(NODE_DIR, NODE_ID));
    assert.equal(target.currentPrimary, "aaa-extra.html");
  });

  it("传入 diskFiles 时不再读盘（与读盘结果一致）", async () => {
    for (const f of ["b.html", "a.html"]) {
      await fse.outputFile(path.join(NODE_DIR, f), "<h1>x</h1>");
    }
    const viaDisk = await resolveHtmlWriteTarget({ nodeDir: NODE_DIR, nodeId: NODE_ID });
    const viaList = await resolveHtmlWriteTarget({
      nodeDir: path.join(TEST_DIR, "does-not-exist"),
      nodeId: NODE_ID,
      diskFiles: ["a.html", "b.html"],
    });
    assert.deepEqual(viaList, viaDisk);
  });
});

describe("BindingChangeError", () => {
  it("错误信息含节点、写前/写后页面与显式声明提示", () => {
    const err = new BindingChangeError({
      nodeId: "demo-node",
      before: "learn-decompose.html",
      after: "demo-node.html",
    });
    assert.equal(err.name, "BindingChangeError");
    assert.equal(err.info.before, "learn-decompose.html");
    assert.equal(err.info.after, "demo-node.html");
    assert.ok(err.message.includes("demo-node"));
    assert.ok(err.message.includes("learn-decompose.html"));
    assert.ok(err.message.includes("allowBindingChange"));
  });
});
