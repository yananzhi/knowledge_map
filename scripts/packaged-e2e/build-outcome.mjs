/**
 * build-outcome.mjs — packaged-e2e `--build` 步骤的结果判定。
 *
 * 抽成纯函数是为了可单测。判定依据是**产物完整性**，不是 build_exe.bat 的退出码：
 *
 *   1) 退出码 0 且产物齐 → 成功。
 *   2) 退出码非 0 但产物齐 → **也算成功**（build_exe.bat 收尾报告块有个 cmd 语法错，
 *      会打印 `. was unexpected at this time.` 并以 255 退出，而 electron-builder
 *      其实已经完整产出 setup.exe + blockmap + zip + latest.yml）。
 *   3) 产物不齐 → 失败。这是真正要拦的场景：Windows 开发者模式未开启时
 *      electron-builder 在建符号链接那步就挂了（`7za ERROR: Cannot create
 *      symbolic link`），只留下半拉子的 win-unpacked、没有安装包；拿它跑 E2E
 *      等于把「打包失败」放行。
 *
 * 为什么要求「安装包」而不只是「exe 存在」：exe 在 electron-builder 早期就已写入
 * win-unpacked，区分不了「打包到一半挂掉」和「真成功」；NSIS 安装包是最后才产出的
 * 目标产物，它能存在才说明 electron-builder 跑到了终点。
 */

/**
 * @typedef {{ ok: boolean, reason: "ok" | "ok-bat-exit-quirk" | "exe-missing" | "installer-missing" }} BuildOutcome
 */

/**
 * 判定 `--build`（build_exe.bat --ci）是否真正成功。
 *
 * @param {{ exitStatus: number, exeExists: boolean, installerExists: boolean }} input
 * @returns {BuildOutcome}
 */
export function resolveBuildOutcome({ exitStatus, exeExists, installerExists }) {
  if (!exeExists) return { ok: false, reason: "exe-missing" };
  if (!installerExists) return { ok: false, reason: "installer-missing" };
  if (exitStatus !== 0) return { ok: true, reason: "ok-bat-exit-quirk" };
  return { ok: true, reason: "ok" };
}
