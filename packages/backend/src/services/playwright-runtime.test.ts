/**
 * playwright-runtime.test.ts — 工程内浏览器运行时解析的纯函数/状态测试。
 *
 * 不启动浏览器，只验证：
 *   - 从 playwright-core/browsers.json 读出的 revision
 *   - 平台可执行文件相对路径
 *   - KW_PLAYWRIGHT_BROWSERS_PATH 声明但缺失时 → missing（不回退用户缓存）
 *   - ensure 会把 env 指到声明路径（让 Playwright 报错路径一致）
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fse from "fs-extra";
import { createRequire } from "node:module";
import {
  executableRelPathFor,
  ensurePlaywrightRuntime,
  isRuntimeUnavailable,
  readRequiredRevision,
  resetPlaywrightRuntimeForTests,
  resolvePlaywrightRuntimeStatus,
  runtimeErrorText,
} from "./playwright-runtime.js";

const requireFromHere = createRequire(import.meta.url);
const playwrightCoreDir = path.dirname(
  requireFromHere.resolve("playwright-core/package.json"),
);

describe("playwright-runtime", () => {
  let tmpDir: string;
  let previousKw: string | undefined;
  let previousStandard: string | undefined;

  beforeEach(async () => {
    tmpDir = await fse.mkdtemp(path.join(os.tmpdir(), "kw-pw-runtime-"));
    previousKw = process.env.KW_PLAYWRIGHT_BROWSERS_PATH;
    previousStandard = process.env.PLAYWRIGHT_BROWSERS_PATH;
    delete process.env.KW_PLAYWRIGHT_BROWSERS_PATH;
    delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    resetPlaywrightRuntimeForTests();
  });

  afterEach(async () => {
    if (previousKw === undefined) delete process.env.KW_PLAYWRIGHT_BROWSERS_PATH;
    else process.env.KW_PLAYWRIGHT_BROWSERS_PATH = previousKw;
    if (previousStandard === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else process.env.PLAYWRIGHT_BROWSERS_PATH = previousStandard;
    resetPlaywrightRuntimeForTests();
    await fse.remove(tmpDir);
  });

  it("从 browsers.json 读到 headless-shell 的 revision", () => {
    const revision = readRequiredRevision(playwrightCoreDir);
    assert.equal(typeof revision, "string");
    assert.ok(revision.length > 0, "revision 不能为空");
  });

  it("按平台拼出可执行文件相对路径", () => {
    if (process.platform !== "win32") return;
    const rel = executableRelPathFor("1223", "win32", "x64");
    assert.ok(rel !== null);
    assert.ok(rel.includes("chromium_headless_shell-1223"));
    assert.ok(rel.endsWith("chrome-headless-shell.exe"));
  });

  it("KW_ 声明但目录不存在 → missing，且不静默回退", () => {
    process.env.KW_PLAYWRIGHT_BROWSERS_PATH = tmpDir;
    const status = resolvePlaywrightRuntimeStatus();
    assert.equal(status.kind, "missing");
    assert.ok(isRuntimeUnavailable(status));
    assert.ok(runtimeErrorText(status).includes(tmpDir));
  });

  it("ensure 把 PLAYWRIGHT_BROWSERS_PATH 指到声明路径（即使缺失）", () => {
    process.env.KW_PLAYWRIGHT_BROWSERS_PATH = tmpDir;
    const status = ensurePlaywrightRuntime();
    assert.equal(status.kind, "missing");
    assert.equal(process.env.PLAYWRIGHT_BROWSERS_PATH, path.resolve(tmpDir));
  });

  it("KW_PLAYWRIGHT_RUNTIME=off → 不介入（user-cache）", () => {
    process.env.KW_PLAYWRIGHT_RUNTIME = "off";
    try {
      const status = resolvePlaywrightRuntimeStatus();
      assert.equal(status.kind, "user-cache");
    } finally {
      delete process.env.KW_PLAYWRIGHT_RUNTIME;
    }
  });
});
