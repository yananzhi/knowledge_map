# 2026-12-25 Code Review — Knowledge World（doc 工作树）

> 本目录只做 Review 记录与交接；不改 `docs/**`。代码修复与回归测试在 `doc` 分支本地提交（不 push / 不 rebase）。
> 运行环境：Node `v20.19.1`（`C:\Users\HONOR\AppData\Local\nvm\v20.19.1\node.exe`），`CODEBUDDY_SAFE_DELETE_ENABLED=0`。
> 工作树：`D:\work_dir\knowledge_map\.claude\worktrees\doc`，分支 `doc`。

## 范围

- 基线：`966150f5 release: KnowledgeWorld 2.2.0`（初始导入，4562 文件）——**excluded: initial import**，不做逐文件 Review。
- 纳入：`966150f5..e3e33dec` 共 **41** 个提交（含基线快照 `5dee9a03`、文档提交 `e3e33dec`）。
- 重点风险域：Agent 流程/工具、聊天上下文与会话压缩、数据迁移与向后兼容、文件 I/O 与导入导出、并发协调、鉴权/安全、前端状态与持久化。
- 已知限制：巨型提交的 fixtures / recordings / snapshots / 批量 sidecar 只抽查，不逐行读；triage 不等于逐行审完，表中状态已如实区分。

## 方法（循环）

1. 对每个提交先看 `--stat` + 第一方源码 diff + 调用方 + 测试缺口；发现疑点登记 `candidates.md`。
2. 写最小确定性复现测试，先跑出红；确认后按 TDD 修复并保留回归测试（修完去掉 `BUG:` 前缀）；证伪写入 `not-bugs.md`。
3. 修复后跑 backend 构建、完整 `smoke`、完整 `pre-commit`（完整日志在 `data/logs/review/`）。
4. 同一工作树不并发跑测试；不修改 `docs/**`、`.env`、不新增依赖、不 push/rebase。

## 状态图例

`pending` 未审 / `triaged` 仅读提交说明、stat、文件清单或少量抽查 / `deep-reviewed` 已读第一方源码与测试 / `fixed` 发现并修复（记录在 candidates） / `not-bug` 写测试或代码证据证伪 / `unconfirmed` 有疑点但无法稳定判定 / `excluded` 不纳入（初始导入）/ `docs-only` 仅文档。

## 41 个提交进度表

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
| 21 | 1e147b71 | 12-22 | feat(concurrency): implement stage 0-4 concurrency coordinator and acceptance | 142 / +19373 -1754 | 并发/迁移（高） | triaged（核心链路抽查：session-turn-registry 细读 + 文件清单；未写用例） |
| 22 | f15b9349 | 12-22 | fix(frontend): keep running LLM turn when entering map edit mode | 11 / +243 -330 | 前端状态 | pending |
| 23 | fb8ef1c3 | 12-22 | fix(map): select page nodes in edit mode and verify node-type matrix | 5 / +380 -4 | 地图/节点 | pending |
| 24 | 1863b7cb | 12-22 | fix(migration): upgrade legacy maps before concurrency validation | 20 / +613 -86 | 迁移（高） | deep-reviewed（部分：legacy-tree-v18 / upgrade-map-v18 / disk-normalizer / startup / data-migrators；未发现可证实 bug） |
| 25 | 40571ecd | 12-22 | fix(frontend): open and refresh page tabs in their map | 9 / +245 -48 | 前端状态/地图 | pending |
| 26 | b7f7dc08 | 12-23 | test: cap smoke under 60s, pre-commit under 5min, add full test suite | 19 / +8359 -501 | 测试基建 | triaged |
| 27 | aaa8616c | 12-23 | fix: isolate per-map persisted UI state and unblock migration/E2E regressions | 8 / +179 -51 | 持久化/迁移（高） | pending |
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
| — | 966150f5 | — | release: KnowledgeWorld 2.2.0（初始导入） | 4562 files | — | excluded: initial import |

> `deep-reviewed（部分）` = 已读该提交的核心第一方代码与新增测试，但尚未覆盖全部边缘调用方；后续轮次继续。
> 另：lead 转交的 C-002（前端引用卡片无上限）已确认并修复，本地提交 `b07a6491`；来源跨 `SELECTION_CONTEXTS_MAX` schema 与 `ChatPanel.addSelectionToInput`（`83ffed12` 的 current-context 提交及后续 selection 提交），不在单一提交行内。
> 另：C-006/C-007 为 pre-commit 既有阻塞（初始导入即存在），已修复；见 candidates。C-008 为错题本毕业后再次答错的语义冲突，已用探索性测试证实“当前=累计口径”，需产品决策；非 41 提交引入。

## 当前 cursor 与下一步

- cursor（第 2 轮结束）：`1e147b71` 仅 triaged（读文件清单/测试清单 + `session-turn-registry.ts` 全文与并发/chat 接线，未深挖 map-service/journal/lock-manager/recovery 全部）；`1863b7cb` 已深读核心迁移链路（legacy-tree-v18、upgrade-map-v18、disk-normalizer V17 分支、startup `setStartupCompatibility`/`completeConcurrencyStartup`、data-migrators 回退判断、legacy-upgrade.test），未发现可证实 bug，未写新测试。下一轮建议继续 `1863b7cb` 的 `retireLegacyNormalizationIsolation`/多父+重复边/陈旧 parent 边界，再进入 `1e147b71` 的 journal/lock-manager/process-ownership/recovery 与 map-service 并发改造；随后 `2099c315`、`d423ef29`、`aaa8616c`、`8865c77e`。
- 下一步建议（按风险/新提交优先）：
  1. `1e147b71`（并发协调 stage 0-4，142 文件）与 `1863b7cb`（迁移先于并发校验）；
  2. `2099c315`（答案逐项解析 V3）、`d423ef29`（笔记 direct tool edits）；
  3. `83ffed12` 的 V19 迁移与 current_context 剩余分支；
  4. `aaa8616c`（按地图隔离持久化 UI 状态）；
  5. `8865c77e`（笔记哈希自动同步与冲突对比）；
  6. C-008（错题本毕业后再次答错仍立即重新 cleared）——需产品拍板“累计 vs 再错回薄弱”，再决定是否改 `quiz-evaluate` 计数语义/文档口径（详见 candidates）；
  7. 继续 `1863b7cb` 边界用例（重复边、陈旧 parent、正常化隔离标记退役）与 `1e147b71` 的 journal/lock-manager/recovery/process-ownership；
  8. 可考虑为 C-006 暴露的兼容模式行为（后台 reconcile 在 map 缺失时自动重建默认地图）补设计确认/回归测试。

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
- 本轮两个修复提交都在本地 `doc` 分支，未 push、未 rebase；`plan/review/**` 与 `data/logs/review/**` 未提交（留给协调者收口）。

## 文档交接（给协调者 / 文档代理；本 Agent 不修改 docs）

- C-001（手动 `/compact` 在旧检查点失效后无法重新压缩）修复后，用户可见行为：被编辑/删除覆盖历史后再次 `/compact` 现在可以成功生成新检查点并替换旧检查点；`docs/核心agent设计/会话上下文压缩-Compact使用说明.md` 的“当前边界/一致性”可按需补充一句。
- C-002 已修复（前端限制引用卡片 ≤20 并给出提示）：需更新 `docs/核心交互设计/划选引用与聊天输入区交互设计.md` 的“上限”与未解决项、`docs/分析/2026-12-25-设计文档同步报告-界面与内容.md` 第 83 行（“建议后续在 UI 侧限制或提示”），以及用户手册中关于“填入到会话”的说明（如提及数量上限）。
- C-008 文档口径（待产品定案后统一）：`docs/UI功能设计/考试功能设计.md:144,162` 写“连续答对 ≥3 次”，`docs/内容设计/考试数据格式详细设计.md:635,1639` 写“累计做对 ≥3 次（跨考试累计）”，`docs/用户手册/07-测验与错题本.md:127-129` 同时写“毕业后再错会回到薄弱”和“累计相加达 3 次毕业”。代码实际为累计口径；若产品选“累计”，需删除手册中“再错回薄弱”的表述并把“连续”统一为“累计”；若选“再错回薄弱”，需先定义连续计数/重置规则并评估 `quiz-evaluate` 计数语义与数据迁移（见 candidates C-008）。
- C-006 残留观察：compat 模式下 fire-and-forget profile reconcile 的 `readFullMap` 在 map.json 缺失时会自动初始化默认地图；若产品要消除生产中的理论窗口（删除地图时 reconcile 在飞），仅允许 domain 模式抛错/跳过即可，文档无需变更（除非拍板要改行为）。
- 新增用户可见文案键 `selection.cardLimitReached`（zh-CN/zh-TW/en-US）：中文为“单条消息最多引用 {{max}} 张卡片，请先发送或移除部分卡片”。
- 本轮未改动任何对外协议/数据版本；`ChatCompaction` 字段与路由语义保持不变。
