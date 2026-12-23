# 测试套件计时盘点与精简报告（2026-12-23）

环境：Windows / Node **v20.19.1** / 22 逻辑核 / 32GB；所有测试进程设 `CODEBUDDY_SAFE_DELETE_ENABLED=0`。
完整原始日志：`data/logs/test-suite-timing/`（gitignored，约 22MB）；原始计时 JSON：`plan/tmp/2026-12-23-test-suite-timing/artifacts/`。

## 1. 结论（目标达成）

| 套件 | 优化前 | 优化后（实测） | 硬目标 |
|---|---|---|---|
| Smoke (`smoke`) | **572.5s**（backend:manifest 523.6s + frontend:manifest 39.8s） | **~35.5s**（backend:manifest 16.1s + frontend:manifest 13.4s + shared/electron/audit/scripts ~6s） | **< 60s ✅** |
| Pre-Commit (`pre-commit`) | 超过 10 分钟即中止（仅跑完第一个 backend chunk 就 >10min；按全量逐文件实测推算 >13min） | **~224s**（backend:precommit 155.8s + frontend:precommit 61.7s + 其余 ~6s） | **< 5min ✅** |
| Full Test (`full`) | 无此套件（长用例混在 pre-commit 里） | 新增；承载 Full-only 长用例 + 真 Chromium + E2E + real LLM（周度/大版本跑） | 无硬上限 |

## 2. 基线测量

### 2.1 原始 Smoke（`data/logs/test-suite-timing/smoke-baseline.log`）

```
browser:preflight  PASS  0.5s
shared             PASS  2.6s
backend:manifest   PASS  523.6s   ← 231 files @ concurrency 2
frontend:manifest  PASS  39.8s
electron           PASS  0.8s
audit              PASS  0.2s
scripts            PASS  5.0s
TOTAL              PASS  572.5s   （墙钟 573s）
```

TAP 聚合显示 backend:manifest 里已混入大量后来变重的用例（原样来自 2026-08-26 清单）：
`note-history-restore` 89s、`note-proposal` 40s、`map-service` 26s、`share-import-plan` 20s、
`note-routes` 20s、`cc1` 16.6s、`map-service-move-clone` 13s、`data-migrators-note` 12s、
`share-plan-import` 12s、`transfer-crowtest` 11s……

### 2.2 原始 Pre-Commit

整跑 `pre-commit` 在进入第一个 backend chunk（150 文件，concurrency 2）后超过 10 分钟仍未结束，
为不阻塞后续工作而中止。改用逐文件测量覆盖全部 533 个 mock 文件：

- `artifacts/backend-all.json`：concurrency=8，逐文件单独 spawn，总墙钟 **713.3s**（12 分钟）；
  每文件耗时总和 4878s（含并发争抢与进程启动开销，用作排序/占比）。
- `artifacts/frontend-vitest.json`：全量 213 文件，forks=4，墙钟约 **96.6s**（测试段合计 122.4s）。
- 结论：原 pre-commit 实际 >13min；且大头并不是"文件多"，而是 96 个重文件（详见 §3）。

## 3. Full-only 清单与价值审视（不是"看名字降级"）

`scripts/full.manifest.json` 选出 **96 backend + 29 frontend** 长用例，只从快速门禁移到 Full Test，
**没有删除任何用例**。选择依据：backend 取逐文件实测 ≥8s 的 82 个 + 全部 14 个真 Chromium 文件
（其中 6 个实测 <8s 也强制归 Full，因为必须起真浏览器）；frontend 取实测 ≥1s 的 29 个。

### 3.1 Backend Full-only（96）

| 类别（代表文件） | 守护的不变式 / 为什么不能删 | 为什么归 Full |
|---|---|---|
| 真数据 no-crash/回退家族：`cross-func-r1-r3-r4` / `r5` / `r6-r7` / `r2`、`cross-func-c1-c2-c3` / `c6` / `c7` / `c8` / `c9-c10` / `d6` | INV-4a/4b：208 节点真实数据 + abort/cancel/并发导出/回退下不崩、不卡死；混乱后能回退到结构一致的 Git 快照。每个文件覆盖不同的操作对（建节点/改节点/合并/删除/导出），删任一会丢特定交错路径 | 真实大 fixture + 大量 git 子进程；实测单文件 30s~414s |
| Git / Note 历史：`git-state-service`、`git-state-service-restore-transaction`、`git-pending-snapshots`、`note-history-restore`、`note-proposal`、`note-routes`、`note-routes-from-message`、`tools/note-tools` | note 版本/恢复预览过期 409、幂等、未提交保护、按不可变 UID 找回历史；Git 快照/事务/回滚一致性 | 每个操作都走真实 git（Windows 单次 spawn ~100–200ms；单文件 10s~116s） |
| 数据/格式迁移：`data-migrators`、`data-migrators-note`、`map/link-migrate`、`map/link-migrate-review`、`layout-migration`、`startup-maintenance` 等 | 旧版 `_version` 升级、损坏文件 fail-open/fail-closed、回滚、幂等、link_target 补空 | git 初始化 + 多用户迁移；单文件 8~108s |
| 计划包/共享格式：`share-plan-import`、`share-plan-export`、`share-service`、`share-import-plan`、`share-export-plan`、`share-plan-package`、`share/plan-*`、`share-routes-f06*` | ZIP `format_version`/`data_version` 兼容、未来版本拒绝、预览 stale、导入幂等/部分失败、链接重写、死链；格式变更必须保持向后兼容 | 40+ 用例的正交矩阵；单文件 8~53s |
| Agent 流程/工具/技能：`agent-flow`、`tools`、`skill-batch-flow`、`b3b-isolation-review`、`skill-author-flow`、`learning-tools`、`quiz-evaluate`、`context`、`prebuild-map-structure`、`profile-service` 等 | 工具调用序列、SSE 事件契约、Guard/观察域、skill 激活/委托/冻结会话、学习工具装配 | 60+ 用例大文件或长流程；单文件 8~101s |
| 并发/崩溃恢复：`stage2-addnode-crash`、`journal-crash-recovery`、`resume-kill-e2e`、`preview-service`、`snapshot-service`、`legacy-upgrade` 等 | 强杀/重启续跑、journal 恢复、不变量一致性 | 真子进程/强杀/文件事务；单文件 8~57s |
| Map/Chat 核心：`chat-service`、`map-service`、`map-service-move-clone`、`map-sync`、`map-transfer/*`、`map/link-*` 等 | 会话持久化语义、树移动/clone/rename、跨图转移与 undo、链接删除清理 | 大文件或大量文件系统操作（`map-service` 26s，已优化压力用例仍 ~22s） |
| 真实 Chromium（14 个）：`validate-html*`、`visual-review/capture/*`、`visual-review/pipeline/integration`、`browser-availability` | 真实 Chromium 渲染/DOM/截图/交互采集/视觉审核集成；jsdom 无法替代（S7 曾抓到 PNG 贴 JPEG 标签） | 需真浏览器，串行约 8min+ |

### 3.2 Frontend Full-only（29）

均为重型 jsdom/组件交互文件（实测 1s~10s）：`ChatPanel.ask-remount`（ask 卡片重挂载/轮询保活，防死锁回归）、
`ChatPanel.test`（流式回调会话隔离）、`ChatPanel.batch-inline*`、`ChatPanel.cross-func-c12`、`ChatPanel.ask-session-isolation`、
`KnowledgeMap.test`（74 测试核心交互）、`KnowledgeMap.insert-center` / `restore-center` / `edit-state-machine` / `inline-edit` /
`cross-func-m3/m4`（移动端/桌面端 parity）、`cross-func-r8a-large-map-render`（大图渲染）、`ImportModal.plan`（J01–J26 计划包分支矩阵）、
`TransferModal.f07`（F07/F08 跨图预览/确认/竞态）、`NodeSearch`、`open-debug`（window.open 防 tabnabbing）、
`DeploymentModeContext`、`SettingsPanel.*` 模型列表/thinking/vision/openai-store、`LlmConnectionManager.model-metadata`、
`Layout.search-open`、`LearningPlanPanel`、`ModelSeat`、`NoteViewer.paste`、`DependencyGraphEditor`。

这些文件里的真实计时等待（如 `TransferModal.f07` 的 400ms/120ms/300ms、`KnowledgeMap.insert-center` 的 500/300/1500ms）
是次要原因，主因是组件/模块图重（jsdom 渲染 + 大量测试）。完整保留在 Full Test。

### 3.3 重合度分析结论

- 全库 533 个 backend mock 文件共约 5,276 个不重复 `it` 标题；**跨文件完全同名的 31 处**都是通用短名
  （如 `returns null for empty string`、`非法 userId → 400`），分属不同模块/路由，不是语义重复。
- 看似相近的文件群经逐对比较是**分层/互补**而非重复复制：
  - `share-routes-f06.test.ts`（路由层 8 例：绑定/令牌/归档） vs `share-routes-f06-review.test.ts`（6 例：评审发现的不同 bug 注入：
    校验期错误不判死、sidecar 丢失/损坏、id_prefix 绑定、同 operationId 并发只落一次）——没有重叠断言。
  - `share-plan-import.test.ts`（P01–P12 / V13–V20 / I30–I57 服务层矩阵） vs `share-import-plan.test.ts`（路由层 400 中文错误映射、
    ZIP 组装、Git 快照前后状态、快照失败拒绝写入）——覆盖 HTTP 契约与落盘快照，删任一层都会漏。
  - `map/link-migrate.test.ts`（V14→V15 基础 + 幂等） vs `link-migrate-review.test.ts`（非对象/数组/null/损坏 JSON/并发双跑/
    warn 带 userId 的回归锁）——互补。
  - `llm-connections.test.ts` vs `llm-connection-review.test.ts`：基础功能 vs 评审缺陷回归（当前工作树有在途改动，未触碰）。
- 因此本轮**不删除任何用例**；只把长/重用例移入 Full Test，并对两个高收益的真实等待做等价提速（§4）。

## 4. 实施的优化

### 4.1 分层与清单
- `scripts/smoke.manifest.json`：由 231 backend / 45 frontend 重新按实测筛选为 **96 / 42**（<2.2s 且高价值；另外手工补入
  `guard.test.ts`、`map-tools-note-guard.test.ts`、`tool-slots.test.ts`、`map-service-path-guard.test.ts`、
  `map-reserved-id.test.ts`、`cross-func-cc2-lock-primitive.test.ts` 等默认约束守卫）。
- 新增 `scripts/full.manifest.json`：**96 backend / 29 frontend** 长用例（Full Test 专用）。
- 新增 `scripts/test-manifest-guard.test.mjs`（属于 `scripts` 套件）：校验两份清单条目存在、互斥、非空、
  真 Chromium 14 文件全在 full-only 且不在 smoke。
- `packages/backend/scripts/run-tests.ts`：新增 `precommit`（mock − full-only，437 文件）、`full-only`（96 文件）scope，
  并做路径存在性 + smoke/full 互斥校验。
- `scripts/test.mjs`：
  - smoke = manifest + shared/electron/audit/scripts（去掉不相关的 browser preflight）；
  - pre-commit = 全量 mock − full-only；新增 `full`/`full-test` 目标（preflight + precommit + full-only + 真 Chromium +
    e2e + note-editor + backend:real；`--no-real` 跳过 LLM）；
  - 并发动态化：backend `min(8, cores-2)`，frontend forks `min(6, floor(cores/3))`，可环境变量覆盖；
  - frontend 直接 spawn `node_modules/vitest/vitest.mjs`（shell:false，Windows 命令行上限从 cmd.exe 8k 提到 32k，
    全量清单单进程）；shared 直接 node `run-tests-glob.mjs`；新增 `backend:precommit`/`backend:full-only`/
    `frontend:precommit`/`frontend:full-only` 单项目标。

### 4.2 用例等价提速
- `src/agents/skill-batch-cancel-routing.test.ts`：原本故意等 `ask_user` short 档 120s 超时自动续跑（注释写"本用例约 2.5 分钟"，
  实测 **123s**）。改为 `startAskAutoAnswer` 在真实挂起时提交 ask-response（真实工具唤醒路径），
  并断言 `answered.length >= 1`；超时分支由 `ask-user-tool.test.ts` 用注入短超时独立覆盖。实测 **123s → 2s**。
- `src/services/map-service.test.ts` 原子发布压力回归：4×60 写 / 20k payload 缩为 3×20 写 / 4k payload
  并让 prober 用 `setImmediate` 让出事件循环；仍保留 60 次并发读改写 + 裸读无 torn 检测。单文件 26s → 22s
  （压力子用例 4.3s）。保留在 Full Test。

## 5. 优化后实测

| 运行 | 日志 | 结果 |
|---|---|---|
| Smoke 第 1 轮（裁剪后） | `data/logs/test-suite-timing/smoke-pruned1.log` | 41.3s 全绿 |
| Smoke 第 2 轮（补入守卫文件后） | `data/logs/test-suite-timing/smoke-pruned2.log` | 38.7s 全绿（墙钟 40s） |
| Smoke 最终验收 1 | `data/logs/test-suite-timing/smoke-final1.log` | **37.5s** 全绿（墙钟 38s） |
| Smoke 最终验收 2 | `data/logs/test-suite-timing/smoke-final2.log` | **38.8s** 全绿（墙钟 39s） |
| Pre-Commit 第 1 轮 | `data/logs/test-suite-timing/precommit-new1.log` | 244.3s 全绿（backend 171.8s / frontend 66.1s） |
| Pre-Commit 最终验收 | `data/logs/test-suite-timing/precommit-final1.log` | **241.4s** 全绿（backend:precommit 169.9s / frontend:precommit 65.4s，墙钟 242s） |
| Frontend Full-only | `data/logs/test-suite-timing/frontend-full-only-1.log` | **27.4s** 全绿（29 文件） |
| Backend Full-only | `data/logs/test-suite-timing/backend-full-only-1.log` | **1039.1s**（17.3min）：96 文件，93 通过；3 个 pre-existing 失败（见 §6） |
| Real LLM 回放 | `data/logs/test-suite-timing/real-note-create-only-cached.log` | **4s** 全绿（0 token 回放） |
| Real LLM 真机 | `data/logs/test-suite-timing/real-note-create-force-real.log` | **14s** 全绿（测试段 11.4s；`deepseek-v4.1-flash` 非 fast） |
| E2E（完整 35 spec + note-editor） | `data/logs/test-suite-timing/e2e-final2.log` | 墙钟 1407s：e2e 1359.3s（61 过 / 5 败 / 9 跳过）+ note-editor 38.0s（20 过 / 2 败）；失败与本次改动无关（见 §6.3） |
| E2E 修复后全量复验 | `data/logs/test-suite-timing/e2e-final3.log` | e2e **1595.7s（26.6min）66 passed / 0 failed / 8 skipped**；note-editor **30.4s 22 passed**；总 1626.1s |

## 6. 最终验收细节

### 6.1 硬目标达成

- **Smoke < 60s**：最终两轮 37.5s / 38.8s（TOTAL 37.5s / 38.8s，墙钟 38s / 39s），全绿，余量 >20s。
- **Pre-Commit < 5min**：最终 241.4s（墙钟 242s），全绿，余量 ~58s；
  与首轮 244.3s 波动 <3s。组成：backend:precommit 169.9s（437 文件）+ frontend:precommit 65.4s（184 文件）
  + shared 1.4s + electron 0.7s + audit 0.1s + scripts 4.0s。
- **Full Test**：新增 `full` / `full-test` 目标。主要长套件实测：
  frontend:full-only 27.4s；backend:full-only 1039.1s（17.3min，含真 Chromium 14 文件串行约 8min）；
  E2E 见 §6.3（历史 ~50–60min）；真实 LLM real 全量未在本次跑完（单例验证见 §6.2）。

### 6.2 Backend Full-only 结果与 pre-existing 失败

- `data/logs/test-suite-timing/backend-full-only-1.log`：96 文件，chunk1 82 文件（concurrency 8）+ chunk2 14 个真 Chromium（serial），
  墙钟 1039.1s；真 Chromium chunk 内 171 tests 全绿。
- 3 个失败文件（`not ok`：`knowledge-maps/layout-migration`、`map/link-migrate`、`map/link-migrate-review`）：
  单独运行 `link-migrate.test.ts` 同样失败（`upgradeUserData` 返回 `success:false`，`false !== true`），
  与本次清单/并发/测试改动无关；当前工作树在途改动包含
  `packages/shared/src/schemas/config.ts`、`packages/backend/src/services/migration/llm-connections.ts`、
  `packages/backend/src/routes/config.ts`，疑似由该批 WIP 引发。**待 WIP 完成后需重跑这 3 个文件确认**。

### 6.3 E2E 与真实 LLM

- E2E 首次整跑（`data/logs/test-suite-timing/e2e-final.log`）：`e2e` 在 **30s 后端启动超时**处失败（当时无任何 Playwright 用例执行）；
  note-editor 22 用例 20 过 2 败（`undo never clears the loaded note...`、`note06 navigates duplicate headings...`）。
- 排查：手动探测后端冷启动需 **192s**（`packages/backend/data` 累计 112 个用户目录 / 434MB，启动维护扫描全部用户；
  日志停在 `concurrency: runtime started` 后很久才监听端口）。已将 `test.mjs` 的 `startBackend` 默认超时改为
  **300000ms**（可用 `KW_BACKEND_START_TIMEOUT_MS` 覆盖）。
- 重跑 E2E（`data/logs/test-suite-timing/e2e-final2.log`，墙钟 1407s）：
  - `e2e` 默认套件 **1359.3s（22.6min）**：**61 passed / 5 failed / 9 skipped**；后端第二次启动 9.7s（首次维护已完成/缓存）。
  - `e2e:note-editor` **38.0s**：**20 passed / 2 failed**（36.4s 测试段）。
  - 失败明细：`model-seat-switch.spec.ts`、`multi-map-f02-navigation.spec.ts`（2 例）、
    `multi-map-f03-archive.spec.ts`、`multi-map-release.spec.ts`；note-editor 2 例
    （`undo never clears...`、`note06 navigates duplicate headings...`）。
    这些失败均落在本次未改动的应用代码/spec 上（当前工作树有 `NoteEditorView.tsx`/`OutlineTool.tsx`/LLM 连接 UI 等
    在途改动），不是本次测试套件改动引入；`e2e` 首次未达到超时门槛前一个用例都未执行。
- 建议：E2E 依赖的 `packages/backend/data` 里混有大量历史测试用户（`e2e*`、`batch-*` 等），拉长每次冷启动；
  可在不影响数据的前提下清理这类历史用户目录，或在专用隔离数据目录跑 E2E。
- Full Test 组合后预计耗时（不含 real）：precommit ~4min + backend full-only 17.3min + frontend full-only 0.5min
  + e2e 23.3min ≈ **45min**；加上 real LLM 全量（live 单文件可达 20min~2h）更久，符合"周度/大版本跑"的定位。
  本次分别验证了各组成行，未再整跑一次 `full`（避免重复 ~45min + real 全量）。
- 真实 LLM 配置校验：`test-config.json` 的 `real_llm.base_url=https://opencode.ai/zen/go/v1`、
  `model=deepseek-v4.1-flash`（非 `-fast` 变体）、api_key 与用户提供的一致；
  `note-create-real.test.ts` `only-cached` 回放 4s 通过，`force-real` 真机 14s 通过。
- 真实 LLM 全量 suite（120 文件 / 117 real）含 live 套件（单文件可达 20min~2h），本次只做配置与单例验证，
  未整跑；Full Test 中 `backend:real` 默认 `mixed-cache-test`，可用 `--no-real` 跳过。

### 6.4 遗留 / 建议

- 3 个在途 WIP 导致的 full-only 失败需在原改动中处理；若持续存在，Full Test 会一直红（不在 Smoke/Pre-Commit 内）。
- E2E 是最长的固定成本（~50–60min），且依赖真 LLM/真后端；保留在 Full Test，不进入日常门禁。
- 运行长套件时仍须完整日志落盘（勿截尾）；`plan/tmp/2026-12-23-test-suite-timing/logs/` 保留了本轮全量输出（约 17MB+）。
- 清单后续维护：新增长用例时若耗时超过门禁预算，加入 `scripts/full.manifest.json`；
  改动清单后跑 `node scripts/test.mjs scripts`（含 `test-manifest-guard`）。

## 7. 后续修复与二次优化（同日追加）

### 7.1 修复失败（commit `aaa8616c`）

| 问题 | 根因 | 修复 |
|---|---|---|
| Full-only 3 文件失败：`layout-migration` / `link-migrate` / `link-migrate-review` | ① V18 严格树校验后，老夹具本身非法（V1 用例给 `root` 建节点目录 → `INVALID_ID`；V14 夹具 `math.children=["math-density"]` 无该节点 → `MISSING_CHILD`）；② `link-migrate-review` 4 条旧断言仍锁 V18 之前的 fail-open（坏 node/map 跳过继续迁） | 夹具改为合法树（valid node id / 去掉悬空 child）；4 条期望改为 V18 fail-closed（整库回滚、坏文件原样、`_migration_failed`、保留 V14→V15 warn 检查）；`disk-normalizer` 对语义未变节点跳过重写（保住 R8 的 mtime/bytes 不变断言）。单跑 10/10、11/11、5/5 全绿 |
| E2E 多图 4 个失败（f02×2、f03、release） | `usePersistedState` 在 key 变化（切图使 key 从 A 变 B）时不重读新 key，仍持有旧图 state，随后把旧图值写入新图键 → B 图继承 A 图 `collapsedNodeIds`（function 被隐藏）与 `tabs`（标签串图/丢失） | hook 增加 key 变化时重读新键的 render-phase 重置；加单测锁定切 key 不串写。多图 3 个 spec 6/6 通过 |
| E2E `model-seat-switch` | 测试依赖 default 配置里的 `muse-spark-1.3-contributor` Responses 模型，但该模型在当前 key 下已不可用（`/models` 无此模型/区域限制）；V1 default 里只剩失效 huanvel key 的 responses 模型 | 测试自包含：从 default 读 opencode-go 的 base_url/key，为用户自建两条连接（`deepseek-v4.1-flash` chat + `deepseek-v4-pro` responses）；按实际模型断言 route；33s 通过 |
| E2E note-editor 2 个失败 | WIP 已将大纲从弹窗改成常驻侧栏，旧 spec 仍按"点击大纲按钮开 dialog"操作；窄屏下侧栏占 10rem 挤压表格测量 | 按新侧栏交互更新 note06（点击大纲项/折叠展开/实时刷新）；窄屏用例先折叠侧栏再验表格操作；22/22 通过 |
| 冷启动 192s | `packages/backend/data` 112 用户/434MB，首次启动维护全量迁移/扫描；首次完成后第二次启动 9.7-10s | `startBackend` 默认超时 30s→300s（`KW_BACKEND_START_TIMEOUT_MS` 可覆盖）；未删除用户数据 |

### 7.2 二次提速与清理

- **`--test-force-exit`（backend runner）**：大量测试本身早早结束，但 fire-and-forget 后台任务残留 timer
  把进程拖住（实测 R5 单测 5.6s 完成、进程 240s 超时仍未退出）。在 `run-tests.ts` 固定加该 flag。
  - Backend Full-only：1039.1s → **797.6s（13.3min）且 96 文件全绿**（其中浏览器 serial chunk 仍约 8min）。
  - Pre-Commit：241.4s → **224.0s**（backend:precommit 155.8s + frontend:precommit 61.7s）。
  - Smoke：约 **35.5s**（backend:manifest 16.1s + frontend:manifest 13.4s）。
- **删除重复用例**：`share-service.test.ts` 的 3 条 `upgradeManifest` 用例与 `share-plan-package.test.ts`
  C04/C05/C15 重复，删除前者并把 `root_id` 断言补进 C04（保留全部断言点）。
- **删除死用例**：`ChatPanel.test.tsx` 中 2 条长期 `it.skip`（带 TODO，已间接覆盖/需重写 mock）；
  删除只含 1 条永久 skip 的 `e2e/electron-navigate-back.spec.ts`（注释明确真实行为由 packaged-e2e 覆盖）。
  E2E 现有 36 个 spec，默认套件 34 个。
- **未再合并/删除的结论**：全库无跨文件语义重复（精确同名仅通用短名；近似标题对 0）；review/隔离/层级测试
  互补；C6/C7/C8/D6、R 系列共享 harness 但覆盖不同操作交错；合并文件收益（少量启动开销）远小于
  破坏隔离/并行度与失败定位的风险。剩余长用例（R 系列真实数据回退、note 历史/proposal、git/migration、
  真 Chromium 视觉审核、E2E 真 LLM 批次）保留在 Full Test，其中单文件最长的 R5 约 128s（两次 revert 各 ~59s，
  受 Git 逐文件读快照成本支配）。

### 7.3 验证汇总（2026-12-23 追加）

- 后端修复单跑：`layout-migration` 11/11、`link-migrate` 5/5、`link-migrate-review` 10/10、
  `legacy-upgrade` / `stage1-map-integration` / `data-migrators` / `data-migrators-note` /
  `disk-normalizer` / `journal-crash-recovery` 全部通过。
- 前端修复单跑：`usePersistedState.test.ts` 5/5、`ChatPanel.test.tsx` 等 57/57 通过；
  多图 E2E 6/6、note-editor 22/22、model-seat-switch 1/1。
- Full-only 重跑：**PASS 797.6s（96 文件全绿）**。
- Smoke：**PASS 35.5s**；Pre-Commit：**PASS 224.0s**。
- E2E 全量重跑（`data/logs/test-suite-timing/e2e-final3.log`）：**PASS**
  e2e 默认套件 **1595.7s（26.6min）66 passed / 0 failed / 8 skipped** + note-editor **30.4s 22 passed**；
  跳过 8 个均为 env 条件用例（`KW_E2E_REAL_LLM=1` / `KW_E2E_LLM_*` / `PHYSICS_E2E_DATA_DIR`）。
- Full Test 组合预计：precommit 224s + backend full-only 797.6s + frontend full-only 27.4s + e2e 1626s
  ≈ **45min**（不含 real LLM 全量）；全流程各组成行已分别验证通过。

## 8. E2E Mock LLM 化（同日追加）

背景：检查后端日志发现默认 E2E 除了消息类用例外，选中节点/打开笔记触发的 guidance 等也会调用
外部 LLM（上一轮全量 E2E 产生 615 次 opencode + 84 次 commandcode 外呼）；且 `model-seat-switch`
之前依赖真实 opencode 模型（还被改成过昂贵的 deepseek-v4-pro）。按要求：**非真机用例不访问真实 LLM**。

实施：
- 新增 `packages/frontend/e2e/mock-llm-server.ts`：本地 Mock LLM，支持 `POST /chat/completions`
  （openai chat SSE）与 `POST /responses`（openai-responses SSE）以及 GET `/models`；每次启动用随机端口。
- 新增 `global-mock-llm-setup.ts` / `global-mock-llm-teardown.ts` 并挂到 `playwright.config.ts`：
  - 未设 `KW_E2E_REAL_LLM=1` 时：启动本地 mock 服务，临时把 `packages/backend/data` 下所有用户
    LLM 配置（V0/V1）的 base_url 改为本地 mock、key 改为 mock-key（移除 proxy_url），备份到
    `packages/frontend/data-test/e2e-mock-llm/`；全部用例结束后恢复配置并杀掉 mock 进程。
  - `KW_E2E_REAL_LLM=1` 时跳过改写（真机用例走真实配置）。
- `model-seat-switch`：彻底去掉真实 opencode 配置与 key；测试内自建本地 mock 服务，配置两条本地连接
  （openai → `deepseek-v4.1-flash` 仅作 catalog/thinking 档位测试标签、openai-responses → `gpt-6.2-sol`
  同样只是标签），两轮对话全部打到本地 mock（并断言请求只到 `/v1/...`），不访问任何外部模型。
- `mobile-guidance-word`：`page.route` 把 guidance 与 `/api/chat/default` 改为脚本化 SSE，不再触发真实 LLM。
- `selection-ask`：之前已用本地 mock OpenAI server（18590），保持。
- 真 LLM 行为用例统一默认跳过，设置 `KW_E2E_REAL_LLM=1` 才运行：
  `skill-system-chat`（E2E-1/E2E-2）、`skill-system-page`（E2E-3）、`skill-batch-inherit`（E2E-4）、
  `skill-system-review`（E2E-5A/5B）、`skill-batch-trigger`、`concurrency-note-during-turn`、
  `concurrency-session-cancel`、`note-table-live`；以及需要专用 env 的 `llm-multi-model-copy`、`physics-deep-teaching`。

复验（`data/logs/test-suite-timing/e2e-mock-final.log`）：
- 默认 E2E：**61 passed / 0 failed / 13 skipped（490.6s = 8.2min）**；note-editor：22 passed（30.6s）；
  TOTAL 521.2s（8.7min），比 Mock 化前 1626.1s（27.1min）快 **3.1×**。
- 13 skipped 均为显式环境条件（上述真机用例 + llm-multi-model 2 + physics 1）。
- 后端日志 `llm-fetch` 66 次请求全部是本地 mock 端口（127.0.0.1:10068/18590/13135），**外部 LLM 外呼 0 次**。
- 测试结束后用户配置已恢复原值、mock 状态目录已清理；targeted 复测：model-seat-switch 16.4s、
  mobile-guidance-word 8.0s、skill-system-chat 2 条 skip。
