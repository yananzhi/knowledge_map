import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEBUG_TOKEN_FILENAME,
  debugTokenFilePath,
  generateDebugToken,
  resolveDebugToken,
} from "./debug-token.js";

/**
 * 打包版桌面端默认带一个 DEBUG_TOKEN，用户不用在 .env 里配就能打开 Debug 页。
 * 解析优先级：显式环境变量（.env / packaged-e2e 注入） > userData 里持久化的
 * token 文件 > 新生成并落盘。落盘失败也不能影响应用启动（返回内存 token）。
 */

let root: string;
let userDataDir: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "kw-debug-token-"));
  userDataDir = path.join(root, "userData");
  fs.mkdirSync(userDataDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("debugTokenFilePath", () => {
  it("放在 userData 根目录下的 debug-token.txt", () => {
    assert.equal(debugTokenFilePath(userDataDir), path.join(userDataDir, DEBUG_TOKEN_FILENAME));
  });
});

describe("generateDebugToken", () => {
  it("生成 32 位十六进制串，且两次不同", () => {
    const a = generateDebugToken();
    const b = generateDebugToken();
    assert.match(a, /^[0-9a-f]{32}$/);
    assert.match(b, /^[0-9a-f]{32}$/);
    assert.notEqual(a, b);
  });
});

describe("resolveDebugToken", () => {
  it("显式环境变量优先，且不写文件", () => {
    fs.writeFileSync(debugTokenFilePath(userDataDir), "from-file\n", "utf8");
    const result = resolveDebugToken({ userDataDir, envToken: "  from-env  " });
    assert.deepEqual(result, { token: "from-env", source: "env" });
    assert.equal(fs.readFileSync(debugTokenFilePath(userDataDir), "utf8"), "from-file\n");
  });

  it("没有环境变量时读已存在的 token 文件（trim 换行）", () => {
    fs.writeFileSync(debugTokenFilePath(userDataDir), "  persisted-token-123\n", "utf8");
    const result = resolveDebugToken({ userDataDir, envToken: undefined });
    assert.deepEqual(result, { token: "persisted-token-123", source: "file" });
  });

  it("首次运行生成 token 并落盘，第二次读到同一个", () => {
    const first = resolveDebugToken({ userDataDir, envToken: "", generate: () => "0123456789abcdef0123456789abcdef" });
    assert.deepEqual(first, { token: "0123456789abcdef0123456789abcdef", source: "generated" });
    assert.equal(fs.readFileSync(debugTokenFilePath(userDataDir), "utf8").trim(), first.token);

    const second = resolveDebugToken({ userDataDir, envToken: "", generate: () => "ffffffffffffffffffffffffffffffff" });
    assert.deepEqual(second, { token: first.token, source: "file" });
  });

  it("空/纯空白的 token 文件视为无效，重新生成", () => {
    fs.writeFileSync(debugTokenFilePath(userDataDir), "   \n\t\n", "utf8");
    const result = resolveDebugToken({ userDataDir, envToken: "   ", generate: () => "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
    assert.deepEqual(result, { token: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", source: "generated" });
    assert.equal(fs.readFileSync(debugTokenFilePath(userDataDir), "utf8").trim(), result.token);
  });

  it("落盘失败不抛错，仍返回内存 token（应用照常启动）", () => {
    const blocker = path.join(root, "blocker");
    fs.writeFileSync(blocker, "not a directory", "utf8");
    const unwritableUserData = path.join(blocker, "userData");

    const result = resolveDebugToken({ userDataDir: unwritableUserData, envToken: "", generate: () => "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" });
    assert.deepEqual(result, { token: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", source: "generated" });
    assert.equal(fs.existsSync(path.join(unwritableUserData, DEBUG_TOKEN_FILENAME)), false);
  });

  it("未传 generate 时用随机 token（32 hex）并落盘", () => {
    const result = resolveDebugToken({ userDataDir, envToken: undefined });
    assert.equal(result.source, "generated");
    assert.match(result.token, /^[0-9a-f]{32}$/);
    assert.equal(fs.readFileSync(debugTokenFilePath(userDataDir), "utf8").trim(), result.token);
  });
});
