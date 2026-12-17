#!/usr/bin/env node
/**
 * run.mjs — Run packaged-app E2E tests against the PACKAGED Windows Electron app.
 *
 * This is the Windows equivalent of verify-packaged-app.sh (macOS-only). It
 * launches the real dist-electron/win-unpacked/KnowledgeWorld.exe via Playwright
 * + CDP and exercises core UI flows (boot, settings, history, delete/export/
 * import nodes), verifying the obfuscated backend.js + asar + platform adapter
 * all work at runtime.
 *
 * Prerequisites (unless --build):
 *   - dist-electron/win-unpacked/KnowledgeWorld.exe exists (run build_exe.bat)
 *   - node_modules/playwright + @playwright/test installed (hoisted from
 *     packages/backend + packages/frontend devDeps)
 *
 * Usage:
 *   node scripts/packaged-e2e/run.mjs              # run all specs (lingers 3s/step)
 *   node scripts/packaged-e2e/run.mjs --build      # rebuild (build_exe.bat) then test
 *   node scripts/packaged-e2e/run.mjs --interactive # pause after each step until Enter
 *   node scripts/packaged-e2e/run.mjs --linger=0    # no linger (fastest, for CI)
 *   node scripts/packaged-e2e/run.mjs --linger=8000 # linger 8s/step to watch
 *   EXE_PATH=... node scripts/packaged-e2e/run.mjs  # custom exe path
 *
 * --build: delete dist-electron/ and run scripts/build_exe.bat --ci from scratch
 * (SKIP_PACKAGED_E2E=1 is set so build_exe.bat's step 6.5 doesn't recurse into
 * this script). Use this in the `release` target to guarantee a clean build.
 *
 * Exit: 0 = all passed, 1 = one or more failed.
 *
 * NOTE: must NOT have ELECTRON_RUN_AS_NODE set — launchPackagedApp strips it,
 * but if you run this outside Claude Code, ensure it's unset (CLAUDE.md red-line).
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { EXE, PROJECT_ROOT, results, summarize } from "./test-harness.mjs";
import { resolveBuildOutcome } from "./build-outcome.mjs";
import { runSpec as runBasic } from "./basic.spec.mjs";
import { runSpec as runNodes } from "./nodes.spec.mjs";
import { runSpec as runSkill } from "./skill.spec.mjs";

const BUILD = process.argv.includes("--build");

/**
 * Locate the NSIS installer produced by electron-builder. It is the LAST artifact
 * written, so its presence proves packaging reached the end (see build-outcome.mjs).
 * @returns {string | null}
 */
function findInstaller() {
  const dir = path.join(PROJECT_ROOT, "dist-electron");
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return null; }
  const hits = entries.filter((name) => /setup.*\.exe$/i.test(name)).sort();
  return hits.length > 0 ? path.join(dir, hits[hits.length - 1]) : null;
}

if (process.env.EXE_PATH) {
  console.log(`[run] using custom exe: ${process.env.EXE_PATH}`);
}

console.log("=====================================");
console.log("  Packaged-app E2E (Windows)");
console.log(`  exe: ${EXE}`);
console.log("=====================================");

// --build: clean rebuild via build_exe.bat, then test against the fresh exe.
if (BUILD) {
  const distElectron = path.join(PROJECT_ROOT, "dist-electron");
  // Kill any lingering KnowledgeWorld.exe first — if one is still running it
  // holds file locks on app.asar / DLLs and deletion fails with EBUSY.
  console.log("[run] --build: killing any lingering KnowledgeWorld.exe ...");
  try {
    spawnSync("taskkill", ["/F", "/IM", "KnowledgeWorld.exe"], { stdio: "ignore", shell: true });
  } catch {}

  // Delete the old dist-electron. On Windows, app.asar (90MB) is sometimes
  // held by Defender / Search Indexer for a few seconds after the process exits,
  // so fs.rmSync throws EBUSY. Retry with backoff; if it still fails, rename the
  // dir out of the way (rename isn't blocked by file locks) so build_exe.bat can
  // produce a clean dist-electron. The renamed dir is left for manual cleanup.
  /** @param {string} p */
  const tryRemove = (p) => { try { fs.rmSync(p, { recursive: true, force: true }); return true; } catch { return false; } };
  let removed = false;
  for (let i = 0; i < 5; i++) {
    if (tryRemove(distElectron)) { removed = true; break; }
    console.log(`[run] --build: dist-electron locked (EBUSY?), retry ${i + 1}/5 in 1s ...`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!removed) {
    const parked = `${distElectron}.old-${process.pid}`;
    console.log(`[run] --build: could not delete dist-electron (file lock), parking it to ${parked} ...`);
    try {
      fs.renameSync(distElectron, parked);
      console.log("[run] --build: parked. (The old dir is left for manual cleanup.)");
    } catch (e) {
      console.error(`[run] --build: could not delete OR rename dist-electron: ${e.message}`);
      console.error("  Manual fix: close any app holding dist-electron/, then re-run.");
      process.exit(1);
    }
  }

  console.log("[run] --build: running scripts/build_exe.bat --ci (SKIP_PACKAGED_E2E=1 to avoid recursion) ...");
  const r = spawnSync("cmd.exe", ["/c", "scripts\\build_exe.bat", "--ci"], {
    cwd: PROJECT_ROOT,
    stdio: "inherit",
    env: { ...process.env, SKIP_PACKAGED_E2E: "1" },
  });
  // 判据是产物完整性，不是 build_exe.bat 的退出码（理由见 build-outcome.mjs）：
  // 退出码会撒谎——收尾报告块的 cmd 语法错让它以 255 退出，而打包其实成功了；
  // 反过来「exe 存在」也不够——开发者模式未开启时 electron-builder 半路挂掉，
  // win-unpacked 里已经有 exe 了。要求 NSIS 安装包存在才算跑到终点。
  const exeExists = fs.existsSync(EXE);
  const installer = findInstaller();
  const outcome = resolveBuildOutcome({ exitStatus: r.status ?? 1, exeExists, installerExists: installer !== null });
  if (!outcome.ok) {
    console.error(`\n[run] --build: build failed (exit ${r.status}, reason: ${outcome.reason}). Aborting.`);
    if (outcome.reason === "installer-missing") {
      console.error("  electron-builder 没跑到终点（没有 NSIS 安装包产出）。常见原因：");
      console.error("  · Windows 开发者模式未开启：winCodeSign 解压需创建符号链接，会报");
      console.error("    `7za ERROR: Cannot create symbolic link`（发布流程前置条件之一）");
      console.error("  · 网络/镜像问题：electron-builder 下载 Electron 二进制或 nsis 失败");
      console.error("  · 图标缺失：packages/electron/build/icon.ico (256x256)");
      console.error("  重复跑一次不会自愈；请先修掉构建错误。");
    } else {
      console.error("  连 win-unpacked/KnowledgeWorld.exe 都没有，打包在早期就失败了。");
    }
    process.exit(1);
  }
  if (outcome.reason === "ok-bat-exit-quirk") {
    console.warn("[run] --build: build_exe.bat exited non-zero but all artifacts (exe + installer) exist.");
    console.warn("  Treating as success — known quirk of its post-build report block (see build-outcome.mjs).");
  }
  console.log(`[run] --build: build succeeded (installer: ${path.basename(installer)}), now running E2E against fresh exe.\n`);
}

console.log(`  exe exists: ${fs.existsSync(EXE)}`);
if (!fs.existsSync(EXE)) {
  console.error(`\n[run] ABORT: packaged exe not found.\n  Run with --build, or run scripts/build_exe.bat first, or set EXE_PATH.`);
  process.exit(2);
}

if (process.env.ELECTRON_RUN_AS_NODE) {
  console.warn("[run] WARNING: ELECTRON_RUN_AS_NODE is set in the environment. launchPackagedApp strips it for the spawned exe, but if you see 'bad option' errors, something else is wrong.");
}

try {
  await runBasic();
  await runNodes();
  await runSkill();
} catch (err) {
  console.error("[run] FATAL during spec execution:", err?.message ?? err);
  if (err?.stack) console.error(err.stack);
}

const allPassed = summarize();
// Best-effort cleanup of any lingering KnowledgeWorld processes (incl. backend child).
try {
  const { execSync } = await import("node:child_process");
  execSync('taskkill /im KnowledgeWorld.exe /T /F', { stdio: "ignore" });
} catch {}
process.exit(allPassed ? 0 : 1);
