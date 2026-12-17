# 发版脚本默认 heavy 混淆 + 修 release-update.bat 漏调 build:bundle

> 日期：2026-07-07
> 前置：Step 1（backend bundle 4 档混淆）已完成，heavy 档 Windows Electron 包已验证能跑（[obf-archive/heavy/launch-log.txt](../../obf-archive/heavy/launch-log.txt) 铁证）。
> 详细计划见 `.claude/plans/dazzling-wobbling-parnas.md`（plan mode 内部文件）。本文件是 plan/tmp 持久化副本，防 session 中断丢失。

## Context

旬飞决定以后默认用 heavy 编译（已验证运行时无问题），保留 none/light/medium 给 debug。同时发现 [release-update.bat](../../scripts/release-update.bat) 有既有 bug：Step 4 只 `call npm run build`（tsc），Step 5 直接 electron-builder，**漏调 build:bundle**——发版包可能用旧/缺 backend.js。本次一并修。

## 改动清单（5 个文件）

1. **build-bundle.ts**（[packages/backend/scripts/build-bundle.ts](../../packages/backend/scripts/build-bundle.ts)）：`resolveLevel` 默认值 `none` → `heavy`（单一真相源，无论哪条路径调 build:bundle 不传就是 heavy）。
2. **build_exe.bat**（[scripts/build_exe.bat](../../scripts/build_exe.bat)）：Step 3.5 的 `if not defined OBFUSCATE_LEVEL set OBFUSCATE_LEVEL=none` 改成 `heavy`（--ci + 透传已在 Step 2 改好）。
3. **build_exe.sh**（[scripts/build_exe.sh](../../scripts/build_exe.sh)）：Step 4 前加 `export OBFUSCATE_LEVEL="${OBFUSCATE_LEVEL:-heavy}"` + echo + 注释。
4. **prerelease-test-win.mjs**（[scripts/prerelease-test-win.mjs](../../scripts/prerelease-test-win.mjs)）：buildAndPack 里 backend bundle 调用加 `env: { OBFUSCATE_LEVEL: process.env.OBFUSCATE_LEVEL ?? "heavy" }` + log。
5. **release-update.bat**（[scripts/release-update.bat](../../scripts/release-update.bat)）：Step 4 和 Step 5 之间插 Step 4.5 `call npm run build:bundle -w packages/backend`（默认 heavy + 打印档位）。

## 不改的东西

- electron-builder.yml（白名单模式，与混淆无关）
- check-obfuscation.mjs（heavy 已过）
- build_dev_exe.bat（开发版打包，不在发版链路，避免扩大改动面）
- build_mac.sh（mac 打包，本次聚焦 Windows）

## 验证

1. `cd packages/backend && npm run build:bundle`（不传环境变量）→ 日志 `Obfuscation: heavy`
2. `OBFUSCATE_LEVEL=none cmd //c "scripts\\build_exe.bat --ci"` → 降档 debug 生效
3. `scripts\release-update.bat 1.0.1 --skip-upload --skip-test` → 出现 `[Step 4.5] Bundle backend` + `OBFUSCATE_LEVEL=heavy`
4. `node scripts/test.mjs smoke` → 全绿（改的是打包脚本，smoke 不触及，确认没误伤）

## 退出标准

1. build-bundle.ts 不传环境变量默认 heavy。
2. 三个发版脚本默认 heavy、可降档。
3. release-update.bat 补上 build:bundle，不再用旧/缺 backend.js。
4. smoke 全绿。
