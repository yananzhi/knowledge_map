# Step S0.2 — 建分支 + 环境探测

- 时间：2026-08-26T11:45:52Z
- 分支：`refactor/smoke-tests`（从 `dev` @ `f23ee514` 创建）
- 起始 commit：`f23ee514b0755d45a0a9aa0f7d77a93329d874d6`

## 基准环境参数

| 参数 | 值 |
|---|---|
| CPU 核数（backend 并发数） | 4（`os.availableParallelism()`） |
| Node 版本 | v20.19.1 ✓（手动安装至 `/opt/node-v20.19.1-linux-x64/`） |
| npm 版本 | 10.8.2 |
| OS | Linux 6.6.95.bck.2-rc1-amd64 x86_64（Ubuntu 22.04.5 LTS） |
| 起始 commit | f23ee514b0755d45a0a9aa0f7d77a93329d874d6 |
| 工作分支 | refactor/smoke-tests |

## 环境备注

- 沙箱环境为 Linux（非评审时的 Windows），CPU 核数 4（非评审时的 22）。
  按 PLAN.md §1 任务 A 要求，backend 并发数取运行时探测值 = 4。
- 系统默认 Node 为 v22.22.3（fnm 管理），不符合 v20.19.1 要求。
  已从 nodejs.org 下载 v20.19.1 linux-x64 二进制至 `/opt/node-v20.19.1-linux-x64/`，
  所有测试命令通过 `export PATH=/opt/node-v20.19.1-linux-x64/bin:$PATH && unset NODE_OPTIONS` 切换。
  - `NODE_OPTIONS` 环境变量含 `--experimental-strip-types`（Node 22+ 专有），
    在 v20 下会报错，必须 `unset NODE_OPTIONS`。
- 依赖安装：`ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm install --ignore-scripts`
  （electron postinstall 在无 GUI 沙箱中失败，且测试不需要 electron 二进制下载；
  用 `--ignore-scripts` 跳过）。workspace 软链接正常，shared 构建通过。
- 快速冒烟：`node scripts/test.mjs shared` → 207 tests PASS（4.4s）。

## 结论

环境就绪，Node 版本符合要求，进入 S0.3（写 `scripts/flaky-detect.mjs`）。
