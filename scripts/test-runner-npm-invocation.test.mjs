/**
 * test-runner-npm-invocation.test.mjs — 回归守卫：scripts/test.mjs 用 npm 跑脚本时
 * 必须显式写 `run`。
 *
 * 背景（BUG 复现，2026-10-09）：
 *   npm 10 起已取消 `npm <script>` 隐式 shorthand——只有 test/start/stop/restart
 *   这类内建别名例外。scripts/test.mjs 的 e2e target 曾写成
 *   `runCommand("e2e", "npm", ["test:e2e"])`，运行时 npm 只回一句
 *   `Unknown command: "test:e2e"` 并以 1 退出：
 *
 *     [test.mjs] > e2e
 *     [test.mjs] Starting backend on port 3001...
 *     [test.mjs] Backend ready (2.0s)
 *     Unknown command: "test:e2e"
 *     [test.mjs]   FAIL e2e (511ms)
 *
 *   即 e2e 环节 511ms 就“失败”，Playwright 一个用例都没跑——`release` 发版门禁里
 *   的 e2e 长期空转，9 个真实失败因此被隐藏。
 *
 * 该 bug 的失败模式是静默的（套件名照样出现在汇总表里），只能靠静态锁定调用形态
 * 来防回归，故有本测试。
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const RUNNER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "test.mjs");

/** npm 内建脚本别名：`npm <alias>` 是合法调用，不需要 `run`。 */
const NPM_BUILTIN_SCRIPT_ALIASES = new Set(["test", "start", "stop", "restart"]);

/**
 * 解析 `runCommand("<label>", "npm", [<args...>]` 形式，取出数组字面量的首个字符串。
 * @param {string} source
 * @returns {string[]}
 */
function parseNpmInvocations(source) {
  const pattern = /runCommand\(\s*"[^"]*"\s*,\s*"npm"\s*,\s*\[([^\]]*)\]/g;
  const firstArgs = [];
  for (const match of source.matchAll(pattern)) {
    const quoted = match[1].match(/"([^"]*)"/);
    firstArgs.push(quoted ? quoted[1] : "");
  }
  return firstArgs;
}

describe("scripts/test.mjs 的 npm 调用形态", () => {
  const source = readFileSync(RUNNER_PATH, "utf-8");
  const invocations = parseNpmInvocations(source);

  it("解析器未失效（至少解析到 3 处 npm 调用）", () => {
    assert.ok(
      invocations.length >= 3,
      `只解析到 ${invocations.length} 处 npm 调用，正则可能已与源码脱节`,
    );
  });

  it("每处都走 npm run（或内建别名），不裸传脚本名", () => {
    const offenders = invocations.filter(
      (firstArg) => firstArg !== "run" && !NPM_BUILTIN_SCRIPT_ALIASES.has(firstArg),
    );
    assert.deepEqual(
      offenders,
      [],
      `这些调用会被 npm 10 拒绝（Unknown command），须改成 "run", "<script>"：${offenders.join(", ")}`,
    );
  });
});
