# 2026-12-25 Code Review — Knowledge World（doc 工作树）

> 本目录只做 Review 记录与交接；不改 `docs/**`。代码修复与回归测试在 `doc` 分支本地提交（不 push / 不 rebase）。
> 运行环境：Node `v20.19.1`（`C:\Users\HONOR\AppData\Local\nvm\v20.19.1\node.exe`），`CODEBUDDY_SAFE_DELETE_ENABLED=0`。
> 工作树：`D:\work_dir\knowledge_map\.claude\worktrees\doc`，分支 `doc`。

## 范围

- 基线：`966150f5 release: KnowledgeWorld 2.2.0`（初始导入，4562 文件）——**excluded: initial import**，不做逐文件 Review。
- 第一阶段纳入：`966150f5..e3e33dec` 共 **41** 个提交（含基线快照 `5dee9a03`、文档提交 `e3e33dec`）。截至 dev `091a01f7`，总历史已有 55 个后续提交；其中继续跟进 6 个 Review 修复提交、2 个聊天功能提交和 1 个 release 提交；4 个 docs-only 提交与 1 个纯同步 merge 记账但不冒充代码深审。
- 当前最新代码 Review 只读来源：主工作树 dev HEAD `091a01f7`，不在主工作树改文件。doc 分支仍停在 `2b67f339`；未对分支做同步/合并，因而对 `7f0c6503` / `c1322b3b` 的测试证据是在 dev 当前树读取并运行定向测试取得的。
- 重点风险域：Agent 流程/工具、聊天上下文与会话压缩、数据迁移与向后兼容、文件 I/O 与导入导出、并发协调、鉴权/安全、前端状态与持久化。
- 已知限制：巨型提交的 fixtures / recordings / snapshots / 批量 sidecar 只抽查，不逐行读；triage 不等于逐行审完，表中状态已如实区分。

## 方法（循环）

1. 对每个提交先看 `--stat` + 第一方源码 diff + 调用方 + 测试缺口；发现疑点登记 `candidates.md`。
2. 写最小确定性复现测试，先跑出红；确认后按 TDD 修复并保留回归测试（修完去掉 `BUG:` 前缀）；证伪写入 `not-bugs.md`。
3. 修复后跑 backend 构建、完整 `smoke`、完整 `pre-commit`（完整日志在 `data/logs/review/`）。
4. 同一工作树不并发跑测试；不修改 `docs/**`、`.env`、不新增依赖、不 push/rebase。

## 状态图例

`pending` 未审 / `triaged` 仅读提交说明、stat、文件清单或少量抽查 / `deep-reviewed` 已读第一方源码与测试 / `fixed` 发现并修复（记录在 candidates） / `not-bug` 写测试或代码证据证伪 / `unconfirmed` 有疑点但无法稳定判定 / `excluded` 不纳入（初始导入）/ `docs-only` 仅文档。

## 提交进度表（原始 41 项 + 后续跟进）

| # | 提交 | 日期 | 主题 | 文件/增删 | 风险 | 状态 |
|---|---|---|---|---|---|---|
| 1 | 28fc9873 | 12-18 | feat(notes): 插入表格前选择行数与列数 | 11 / +208 -3 | notes 前端 | triaged |
| 2 | bb14bb31 | 12-18 | feat(notes): 为已有表格添加行列加号和就地增删操作 | 9 / +224 -1 | notes 前端 | triaged |
| 3 | d1f54b7f | 12-18 | feat(notes): 增加常用格式和段落工具栏及撤销重做 | 8 / +75 -1 | notes 前端 | triaged |
| 4 | 3ecbc4e9 | 12-18 | feat(notes): 支持插入、修改和移除安全链接 | 7 / +98 -1 | notes 前端/安全 | triaged |
| 5 | f6bf5bda | 12-18 | feat(notes): 支持文内查找高亮、逐项替换和批量撤销 | 9 / +183 -6 | notes 前端 | triaged |
| 6 | 4532f24c | 12-18 | feat(notes): 按标题层级导航并恢复编辑焦点 | 10 / +85 -3 | notes 前端 | triaged |
| 7 | 9dd3864d | 12-18 | feat(notes): 从本地文件和相册插入笔记图片 | 7 / +70 -15 | 文件 I/O | triaged |
| 8 | a38b2a38 | 12-18 | feat(notes): 插入并预览公式，保留独立公式渲染且禁用只读编辑 | 9 / +91 -7 | notes 前端 | triaged |
| 9 | fb820fa3 | 12-18 | feat(notes): 为代码块提供保留缩进的独立复制按钮 | 9 / +101 -2 | notes 前端 | triaged |
| 10 | 613a3aea | 12-18 | feat(notes): 查看并复制当前草稿的 Markdown 原文 | 8 / +74 -1 | notes 前端 | triaged |
| 11 | d074bb8e | 12-18 | fix(notes): 保护笔记加载和撤销历史，改善窄屏表格并补充联合验收 | 13 / +157 -69 | notes 状态 | triaged |
| 12 | 2497d89f | 12-18 | fix(frontend): 知识页标签保活并修复切换标签后滚动位置丢失 | 11 / +435 -171 | 前端状态 | triaged |
| 13 | 8865c77e | 12-18 | feat(notes): 笔记内容哈希版本自动同步、标签保活与冲突对比页 | 33 / +5148 -284 | 并发/持久化 | triaged |
| 14 | 5ccb5cdc | 12-20 | feat(notes): 去掉聊天「新建到…」按钮，改由 agent 自选父节点新建笔记 | 16 / +1902 -313 | Agent 流程 | triaged |
| 15 | 9c5968a5 | 12-20 | feat(selection): 划选文本菜单直接发送到会话并携带选区上下文 | 49 / +4168 -30 | 聊天/上下文 | triaged |
| 16 | 2099c315 | 12-21 | feat(agents): 答案逐项解析与知识点说明（V3） | 182 / +1447 -380 | Agent/提示词 | triaged |
| 17 | 5ff29b02 | 12-21 | test(scripts): 固化 Phase C 前版 cache-hit-report 为 fixture | 2 / +211 -7 | 测试-only | triaged |
| 18 | 81103b04 | 12-21 | feat(visual-review): 接入审核后自动修复并复验（方案一） | 10 / +542 -54 | Agent 流程 | triaged |
| 19 | 80a77191 | 12-21 | feat(notes): 笔记标签页支持在浏览器中打开只读独立页 | 18 / +1262 -12 | 前端/鉴权 | triaged |
| 20 | 5566c9bd | 12-21 | docs: 并发设计审计 §12(F1-F42/D1-D12) 与六项拍板定案 | 1 / +682 | docs-only | excluded (docs-only) |
| 21 | 1e147b71 | 12-22 | feat(concurrency): implement stage 0-4 concurrency coordinator and acceptance | 142 / +19373 -1754 | 并发/迁移（高） | deep-reviewed（部分：journal / lock-manager / process-ownership / recovery / chat-service 锁改造 + session-turn-registry；发现并修复 C-009；map-service 仅读入口） |
| 22 | f15b9349 | 12-22 | fix(frontend): keep running LLM turn when entering map edit mode | 11 / +243 -330 | 前端状态 | pending |
| 23 | fb8ef1c3 | 12-22 | fix(map): select page nodes in edit mode and verify node-type matrix | 5 / +380 -4 | 地图/节点 | pending |
| 24 | 1863b7cb | 12-22 | fix(migration): upgrade legacy maps before concurrency validation | 20 / +613 -86 | 迁移（高） | deep-reviewed（legacy-tree-v18 / upgrade-map-v18 / disk-normalizer / startup / data-migrators / insulation retire；C-010 结论 not-bug） |
| 25 | 40571ecd | 12-22 | fix(frontend): open and refresh page tabs in their map | 9 / +245 -48 | 前端状态/地图 | pending |
| 26 | b7f7dc08 | 12-23 | test: cap smoke under 60s, pre-commit under 5min, add full test suite | 19 / +8359 -501 | 测试基建 | triaged |
| 27 | aaa8616c | 12-23 | fix: isolate per-map persisted UI state and unblock migration/E2E regressions | 8 / +179 -51 | 持久化/迁移（高） | deep-reviewed（部分：usePersistedState key 切换与 disk-normalizer 跳过语义不变重写；未发现 bug，E2E 未细读） |
| 28 | 91286064 | 12-23 | perf(test): force-exit backend runner and drop duplicate/dead tests | 8 / +84 -362 | 测试基建 | triaged |
| 29 | 52c58b12 | 12-23 | test(e2e): use local mock LLM by default and gate real-LLM specs | 14 / +596 -46 | 测试基建 | triaged |
| 30 | 252aa8f5 | 12-23 | feat(selection): 划选填入会话多卡片、笔记独立页可编辑、修复失焦选区发送 | 32 / +1067 -487 | 聊天/笔记 | pending |
| 31 | d423ef29 | 12-23 | feat(notes): direct tool note edits and summarize-to-note styles | 28 / +2018 -1008 | Agent/笔记 | pending |
| 32 | 2b171f59 | 12-23 | fix(notes): render display math and inline math in lists and tables | 6 / +254 -21 | 数学渲染 | pending |
| 33 | bc958fbe | 12-23 | fix(notes): shield inline math from BlockNote markdown parsing | 3 / +138 -25 | 数学渲染 | pending |
| 34 | ca16500e | 12-24 | feat(notes): render GFM Markdown via mdast converter and add Markdown Test suite | 75 / +42777 -187 | 渲染/大数据 fixtures | pending |
| 35 | 83ffed12 | 12-24 | feat(chat): add current context slots and unify exercise pages as quiz | 584 / +8155 -2920 | 上下文/迁移/V19（高） | deep-reviewed（部分） |
| 36 | 61dadfcf | 12-24 | feat(chat): make context card collapsible and cap input area at 3/5 height | 10 / +1665 -130 | 前端状态 | deep-reviewed（部分） |
| 37 | 57497e2e | 12-24 | feat(selection): pair per-card instructions with quote cards | 22 / +1643 -34 | 聊天/上下文 | deep-reviewed（部分） |
| 38 | c0c886c2 | 12-24 | fix(chat): keep toolbar and status bar visible when filling selection into chat | 3 / +49 | CSS/回归 | deep-reviewed |
| 39 | 5f0b83bd | 12-25 | feat(chat): add manual session compaction | 14 / +724 -5 | 会话压缩/持久化（高） | fixed（C-001，`d130abae`） |
| 40 | 5dee9a03 | 12-25 | chore: snapshot current work as dev baseline | 29 / +2377 -93 | 配置迁移/设置（高） | deep-reviewed（部分） |
| 41 | e3e33dec | 12-25 | docs(compaction): add usage and auto compaction design | 2 / +293 | docs-only | triaged |
| 42 | d130abae | 12-25 | fix(chat): allow replacing a stale compaction checkpoint | 2 / +42 -1 | Compact 并发 | fixed（C-001） |
| 43 | b07a6491 | 12-25 | fix(chat): cap pending selection cards at SELECTION_CONTEXTS_MAX | 6 / +54 -2 | 前端/边界 | fixed（C-002） |
| 44 | 26380764 | 12-25 | test(debug): derive browser reason whitelist from BROWSER_HINTS | 1 / +2 -1 | 测试过期 | fixed（C-007） |
| 45 | 91b451ee | 12-25 | fix(tools): let tests drain fire-and-forget profile reconciles | 2 / +30 -6 | 测试隔离/事务 | fixed（C-006） |
| 46 | 67ff9ec4 | 12-25 | docs: sync design docs with reviewed implementation | 23 / docs | docs-only | docs-only |
| 47 | b0e9a201 | 12-25 | docs: add end-user manual | 10 / +2007 | docs-only | docs-only |
| 48 | 0b7aa1b8 | 12-25 | docs(review): record first two review rounds | 4 / +340 | Review 记录 | docs-only |
| 49 | 8d457127 | 12-25 | fix(chat): serialize lazy session backfill with mutations | 2 / +123 -28 | session 并发 | fixed（C-009） |
| 50 | fce2f738 | 12-25 | fix(wrongbook): lock cumulative graduation semantics | 2 / +89 -2 | 错题本累计毕业 | fixed（C-008，产品拍板） |
| 51 | 2b67f339 | 12-25 | docs(review): record round 3 review findings and decisions | 4 / +94 -24 | Review 记录 | docs-only |
| 52 | 7f0c6503 | 12-25 | feat(chat): add context budget diagnostics | 4 / +125 | 上下文预算 | deep-reviewed（当前 dev 只读核心 + 定向测试） |
| 53 | c1322b3b | 12-25 | feat(chat): add automatic session compaction | 45 / +2280 -413 | 会话压缩/预算（高） | deep-reviewed（当前 dev 核心路径 + 定向测试） |
| 54 | 2a9bb8b4 | 12-25 | merge: sync doc worktree into dev | integration merge | 同步 | excluded (integration merge) |
| 55 | 091a01f7 | 12-25 | release: bump version to 3.0.0 | 6 / +11 -11 | release/version | triaged（只改包版本） |
| — | 966150f5 | — | release: KnowledgeWorld 2.2.0（初始导入） | 4562 files | — | excluded: initial import |

> `deep-reviewed（部分）` = 已读该提交的核心第一方代码与新增测试，但尚未覆盖全部边缘调用方；后续轮次继续。
> 另：lead 转交的 C-002（前端引用卡片无上限）已确认并修复，本地提交 `b07a6491`；来源跨 `SELECTION_CONTEXTS_MAX` schema 与 `ChatPanel.addSelectionToInput`（`83ffed12` 的 current-context 提交及后续 selection 提交），不在单一提交行内。
> 另：C-006/C-007 为 pre-commit 既有阻塞（初始导入即存在），已修复；见 candidates。C-008 已由产品拍板“保持累计口径”，第 3 轮按方案 A 清理代码并加回归测试（`fce2f738`）；非 41 提交引入。C-009（chat 懒回填竞态）已修复（`8d457127`）；C-010 结论为预期校验失败（not-bug）。

## 当前 cursor 与下一步

- cursor（第 3 轮结束）：`1863b7cb` 已完成核心 + 边界复查（C-010 结论 not-bug；`retireLegacyNormalizationIsolation` 由既有 legacy-upgrade 测试覆盖）；`1e147b71` 已深读 `journal.ts` / `lock-manager.ts` / `process-ownership.ts` / `recovery.ts` / `session-turn-registry.ts` 与 `chat-service.ts` 锁/事务改造，发现并修复 C-009；`map-service.ts` 只读了 `withWriteLock/withWriteLockTimed/withRevisionedWrite/withStableRead/getLockHolder` 等入口与部分调用方，**尚未**逐条覆盖所有写方法/调用方。
- 第 4 轮（本轮由 lead 接续，Reviewer 子代理因额度错误退出）：只读复核 dev 新提交 `7f0c6503` / `c1322b3b` 的上下文估算、自动 Compact 协调、失败/取消/硬预算和 config/UI 设置；未确认新的代码 bug。dev 当前树定向测试 `chat-context-budget.test.ts`、`chat-auto-compaction.test.ts`、`chat-compaction-summary.test.ts`、`chat-session-compaction.test.ts`、`config-auto-compaction.test.ts` 共 **52/52 PASS**，完整日志 `data/logs/review/2026-12-26-auto-compaction-focused.log`。N-008/N-009 的边界与证据见 `not-bugs.md`。
- 下一步建议（按风险/新提交优先）：
  1. `1e147b71` 剩余：`map-service.ts` 的写方法/事务调用方、`journal-model.ts` 的 `applyJournalStep` 指纹语义、`map/domains.ts`、`map/observation-tokens.ts`、`git-pending-snapshots.ts`；
  2. `2099c315`（答案逐项解析 V3）、`d423ef29`（笔记 direct tool edits / summarize）；
  3. `83ffed12` 的 V19 迁移与 current_context 剩余分支；
  4. `aaa8616c`（按地图隔离持久化 UI 状态）、`8865c77e`（笔记哈希自动同步与冲突对比）；以及 `9c5968a5` / `252aa8f5` / `d423ef29` 等 selection/notes 提交；
  5. 维持开放：C-003（Compact 后 L2 截断关闭）、C-004（摘要 maxOutputTokens 2048）、C-006 残留观察；C-011 两处死分支可按需顺手清理（纯代码异味）。

## 门禁与环境

- 基线：`2026-12-25-baseline-smoke.log`（e3e33dec，smoke 全绿，TOTAL PASS 151.0s）。
- C-001（`d130abae`）：backend build exit 0；定向测试 65/65；完整 smoke **PASS**（62.9s，`2026-12-25-smoke-compact-fix.log`）；完整 pre-commit **FAIL**（315.6s，`2026-12-25-precommit-compact-fix.log`）。
- C-002（`b07a6491`）：frontend build exit 0；定向 vitest 12/12；完整 smoke **PASS**（36.7s，`2026-12-25-smoke-selection-cap.log`）；未重跑完整 pre-commit（前端改动，smoke 已覆盖；pre-commit 失败原因与 C-002 无关）。
- **第 2 轮（vendor/ms-playwright 已就绪）**：
  - C-007（`26380764`）：`debug-routes.test.ts` 改用 `BROWSER_HINTS` 成员断言；单独运行 27/27 pass（`2026-12-25-r2-debug-routes.log`）。
  - C-006（`91b451ee`）：`reconcileProfileFireAndForget` 增加 pending 跟踪 + `waitForPendingProfileReconciles()`，`map-tools-quiz-contract.test.ts` 的 afterEach 先等待再删目录；单独运行 18/18 pass（`2026-12-25-r2-quiz-contract-drain.log`；修复前 9/18 fail：`2026-12-25-r2-quiz-contract-alone.log`）。`self-check-tool.test.ts` 6/6 pass（`2026-12-25-r2-self-check.log`）。
  - backend build exit 0（`2026-12-25-r2-backend-build.log`）。
  - **完整 pre-commit：PASS 293.7s**（`2026-12-25-r2-precommit.log`；shared/backend:precommit/frontend:precommit/electron/audit/scripts 全 PASS）。
  - **完整 smoke：PASS 37.0s**（`2026-12-25-r2-smoke.log`）。
  - C-008：探索性测试证明当前行为为“新错题后立即重新 cleared（累计口径）”，1/1 pass（`2026-12-25-r2-wrongbook-regraduation.log`）；测试已按规则从仓库移除，结论/代码见 candidates。未改产品代码。

- **第 3 轮**（先同步：协调者已收口文档 `67ff9ec4`/`b0e9a201`、Review 记录 `0b7aa1b8`，工作树起点干净）：
  - C-009（`8d457127`）：`ChatService.readSession` 懒回填写盘与并发 mutation 串行化（锁内重读+写回；5 个已持锁 mutation 改走 `loadSessionForMutation`）。红：`2026-12-25-r3-c009-red.log`（49 pass / 1 fail，新增悬停注入测试）；绿：`2026-12-25-r3-c009-green.log`（50/50）。回归测试：`chat-service.test.ts` 的 `lazy backfill cannot overwrite a concurrently appended message`。
  - C-008（`fce2f738`）：产品拍板保持累计口径；清理 `wrongbook-aggregation.ts` 无效 reset 注释/赋值，新增 `67-wrongbook-aggregation.test.ts` 回归 `cumulative graduation: a cleared entry stays cleared after a new wrong answer`（12/12 pass，`2026-12-25-r3-wrongbook-cumulative.log`）。
  - C-010：临时测试证明重复边/多父+陈旧 parent 会被 `planDiskNormalization` 阻断（`2026-12-25-r3-c010-explore.log`）；按迁移契约“校验失败保留旧版兼容”判定为 not-bug，测试移除、不改代码。
  - backend build exit 0（`2026-12-25-r3-backend-build.log`）。
  - **完整 pre-commit：PASS 278.7s**（`2026-12-25-r3-precommit.log`）。
  - **完整 smoke：PASS 41.8s**（`2026-12-25-r3-smoke.log`）。
  - 说明：pre-commit/smoke 在 C-009 与 C-008 改动同时处于工作区时运行；之后按一修复一提交拆成 `8d457127` 与 `fce2f738`，提交未改变代码状态。
  - 备注：`chat-service.test.ts` 与 `67-wrongbook-aggregation.test.ts` 在 `scripts/full.manifest.json` 中（full-only），pre-commit 不会执行；两条新回归已由定向 node --test 实跑通过，`full` 会执行。若要让其进 pre-commit 需调整清单（本轮未改）。
- 本轮两个修复提交都在本地 `doc` 分支，未 push、未 rebase；`plan/review/**` 与 `data/logs/review/**` 未提交（留给协调者收口）。

## 文档交接（给协调者 / 文档代理；本 Agent 不修改 docs）

- 已由协调者收口：C-001 / C-002 的文档交接已完成（设计文档 `67ff9ec4`、用户手册 `b0e9a201`、Review 记录 `0b7aa1b8`）；对应交接项从本清单移除。
- C-008（已决策：保持累计口径）：协调者已更新设计文档 `67ff9ec4` 与用户手册 `b0e9a201`；本轮代码清理 `fce2f738` 仅删除无效 reset 注释/赋值并加回归测试，无用户可见行为变化。无需进一步文档改动；若未来产品改回“再错回薄弱”，需重新同步文档并评估计数语义/迁移。
- C-006 残留观察：compat 模式下 fire-and-forget profile reconcile 的 `readFullMap` 在 map.json 缺失时会自动初始化默认地图；若产品要消除生产中的理论窗口（删除地图时 reconcile 在飞），仅允许 domain 模式抛错/跳过即可，文档无需变更（除非拍板要改行为）。
- 新增用户可见文案键 `selection.cardLimitReached`（zh-CN/zh-TW/en-US）：中文为“单条消息最多引用 {{max}} 张卡片，请先发送或移除部分卡片”。
- 本轮未改动任何对外协议/数据版本；`ChatCompaction` 字段与路由语义保持不变。
