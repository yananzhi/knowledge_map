/**
 * build-outcome.test.mjs — 回归守卫：`--build` 的结果判定必须按**产物完整性**。
 *
 * 背景（两轮实测，2026-10-09 / 10-10）：
 *
 *   A) 开发者模式未开启 → electron-builder 在建符号链接那步失败
 *      （`7za ERROR: Cannot create symbolic link`），重试 4 次后放弃；
 *      此时 dist-electron 里**有** win-unpacked/KnowledgeWorld.exe（早期写入），
 *      **没有** NSIS 安装包。原判据「exe 存在即当成功」把这种半成品放行了 —— 这是
 *      要拦的真 bug。
 *
 *   B) 开发者模式开启 → electron-builder 完整成功（setup.exe 90.9MB + blockmap
 *      + zip + latest.yml 全部产出），但 build_exe.bat 的收尾报告块抛 cmd 语法错
 *      `. was unexpected at this time.`，bat 以 **255** 退出。原注释把这称作
 *      "timing/echo 的已知非零退出怪癖" —— 实测确有其事。
 *
 * 于是「按退出码硬判」会误杀 B（过严），「只看 exe 存在」会放过 A（过松）。
 * 唯一能同时区分两者的判据是**产物完整性**：exe + NSIS 安装包都在 ⇒ 打包跑到了终点。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveBuildOutcome } from "./build-outcome.mjs";

describe("--build 的打包结果判定（按产物完整性）", () => {
  it("退出码 0 且 exe + 安装包都在 ⇒ 成功", () => {
    const outcome = resolveBuildOutcome({ exitStatus: 0, exeExists: true, installerExists: true });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.reason, "ok");
  });

  it("场景 B：退出码 255（bat 收尾怪癖）但产物齐 ⇒ 成功，且标注怪癖", () => {
    const outcome = resolveBuildOutcome({ exitStatus: 255, exeExists: true, installerExists: true });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.reason, "ok-bat-exit-quirk");
  });

  it("场景 A：半成品（有 exe、无安装包）⇒ 失败，不得放行", () => {
    const outcome = resolveBuildOutcome({ exitStatus: 1, exeExists: true, installerExists: false });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, "installer-missing");
  });

  it("连 exe 都没有（打包早期即失败）⇒ 失败", () => {
    const outcome = resolveBuildOutcome({ exitStatus: 1, exeExists: false, installerExists: false });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, "exe-missing");
  });

  it("退出码 0 但产物不齐 ⇒ 失败（退出码不可信，以产物为准）", () => {
    const outcome = resolveBuildOutcome({ exitStatus: 0, exeExists: true, installerExists: false });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, "installer-missing");
  });
});
