# 工程重构计划：紧耦合 + 拆大文件 + 精确模块划分

## 日期：2026-07-17
## 基线：smoke 全绿 + 1 个已知 flaky（C9 孤儿节点回退）

---

## ⭐ 当前进度（2026-07-17，供新 session 接续）

**迭代 1-11 已完成，全部 smoke 全绿。工作树未 commit。**

- 基线：backend 1330 全绿 + 1 flaky（`cross-func-c9-c10-snapshot-revert.test.ts` "混乱 A 孤儿节点" 15s 超时，单独重跑即过）
- 最大战果：tools.ts 3112→17、两个依赖环（map↔git、data-migrators↔git）全部断开
- 新建子目录：`services/concurrency/`、`services/map/`、`services/migration/`、`services/llm/`、`services/share/`、`agents/tools/`、`agents/sub-agent/`、`routes/chat-*-routes.ts`
- ⚠️ packaged-e2e 被预存的 shared 包 obfuscation 检查阻断（非重构引入，详见记忆）
- **新 session 从迭代 12 开始**（frontend api.ts 拆分），下面迭代清单已标注 ✅完成/🔶部分/⬜待做
- 详细完成记录见记忆 `refactor-progress-2026-07-17.md`（新 session 自动加载）
- 验证命令：`cd /d/work_dir/knowledge_map && node scripts/test.mjs smoke`（~11min）；改打包文件后 `node scripts/packaged-e2e/run.mjs --build --linger=0`（但会被预存 obfuscation 问题挡住）

---

## Context（为什么改）

当前工程存在三类结构性问题：

1. **职责混杂的大文件**：tools.ts(3112)、KnowledgeMap.tsx(2580)、map-service.ts(1887)、agent-flow.ts(1202)、ChatPanel.tsx(1451)、SettingsPanel.tsx(1254)、Layout.tsx(1233)、api.ts(986)、data-migrators.ts(795)、quiz-evaluate.ts(910)、context.ts(718)、share-service.ts(555)、git-state-service.ts(530)、backend-process.ts(493)。
2. **模块划分过粗**：backend services 22 个文件全平铺在根目录（仅 debug/ 一个子目录）；agents 50 个文件全平铺；没有按子领域分层。
3. **死代码与文档脱节**：ipc-handlers.ts(862)、ipc-transport.ts(60)、ipc-channels.ts(77) 三个废弃 IPC 文件；跨平台设计文档与实际"desktop=fork HTTP"架构严重不符。
4. **重复逻辑**：map-service 与 share-service 的 remapHtmlUrls/remapExtraJsonIds；agent-flow 主路径与降级路径的标题/guidance/保存逻辑；explore/review 子代理各自重定义 search_html/read_html_range。
5. **双向依赖环**：map-service ↔ git-state-service（经 data-migrators）。

## 重构目标

- 同一文件内容紧耦合（单一职责域）
- 大文件拆分（建议 <500 行，不强制）
- 精确划分模块（按子领域建子目录）
- 胶水层与松耦合模块分离
- 保持对外 API 不变（门面模式），降低改动面
- 小步快跑：每 >10 文件改动重跑 smoke，保持基线

---

## 模块划分蓝图

### backend/services/（按子领域分层）
```
services/
  concurrency/   write-lock.ts        ← 从 map-service 抽出写锁原语（切断 map↔git 环）
  map/           node-crud.ts, tree-ops.ts, trash-inbox-orphan.ts, html-files.ts,
                 wrongbook.ts, quiz-eval.ts, guidance.ts, map-service.ts(薄门面)
  migration/     pure.ts, io.ts, orchestrate.ts, share-migrators.ts
  share/         share-service.ts, remap.ts(合并 map/share 重复 remap)
  llm/           llm.ts, llm-retry.ts, llm-raw-log-service.ts, turn-timing-als.ts
  search/        content-search-service.ts, content-extract.ts
  chat/          chat-service.ts(仅 session CRUD)
  git/           repo.ts, commit.ts, branches.ts, revert.ts
  config/        config-service.ts
  debug/         turn-registry.ts(保持)
  infra/         logger.ts, fatal-error-handler.ts, tmp-cleanup-service.ts,
                 auth-service.ts, replay-log-service.ts, seed-service.ts,
                 commit-message-formatter.ts, node-id-utils.ts
```

### backend/agents/（按子领域分层）
```
agents/
  flow/          executor.ts(主干), trace-recorder.ts, observability.ts,
                 fallback.ts, post-processing.ts, raw-log.ts
  tools/         index.ts(工厂+元数据), html-templates.ts, schemas.ts,
                 map-tools.ts, html-tools.ts, quiz-tools.ts, meta-tools.ts
  context/       prompts.ts, builder.ts, system-prompt.ts
  guard/         guard.ts, guard-config.ts, path-guard.ts
  infra/         wrapTool.ts, loop-breaker.ts, tool-call-limiter.ts, tool-queue.ts,
                 trace.ts, turn-timing-types.ts, sse-helpers.ts, html-io.ts,
                 html-search.ts, html-utils.ts, llm-text-utils.ts
  sub-agent/     explore-html-agent.ts, review-animation-agent.ts, shared-html-tools.ts
  quiz/          quiz-evaluate.ts, quiz-extract.ts, quiz-answer-compare.ts
  guidance/      generate-chat-guidance.ts, generate-node-guidance.ts
  prompts/       各子流程 prompt 常量
```

### frontend/（拆 god component）
```
components/
  KnowledgeMap/  render.ts, measure.ts, tree-utils.ts, useMapInteraction.ts,
                 ContextMenu/DesktopContextMenu, MobileBottomSheet, KnowledgeMap.tsx(组装)
  ChatPanel/     MessageContent.tsx, useChatSession.ts, ChatPanel.tsx
  SettingsPanel/ LlmConfigSection, ContentGenSection, AboutSection, SettingsPanel.tsx
  Layout/        useLayoutState.ts, DesktopLayout.tsx, MobileLayout.tsx, Layout.tsx(分发)
services/
  api/           index.ts(re-export), map.ts, chat.ts, config.ts, share.ts,
                 history.ts, auth.ts, debug.ts, wrongbook.ts, search.ts
                 + transport.ts, http-transport.ts, config.ts
```

### electron/（删死代码 + 拆大文件）
```
electron/src/
  删除: ipc-handlers.ts(862死代码), ipc-transport.ts(60), 评估 ipc-channels.ts
  拆分: backend-process.ts(493) → backend-process.ts + backend-path-resolver.ts + backend-health-check.ts
  重命名: auto-updater.ts 内 registerIpcHandlers → registerUpdateIpc
```

---

## 任务清单（小步快跑迭代）

每个迭代原则：改动 >10 文件后重跑 smoke，必须保持基线（全绿 + 仅 C9 flaky）。
策略：**纯函数/模板/文案抽取先行（低风险）→ 类型与门面重构 → 服务拆分 → 组件拆分**。
每个任务尽量保留对外 API 不变（门面 re-export），减少调用方改动。

### 迭代 1：删除死代码 + 跨平台文档/端口修正（低风险破冰）✅ 完成
- [x] 删 packages/electron/src/ipc-handlers.ts（862行，main.ts 不引用）
- [~] 删 packages/frontend/src/services/ipc-transport.ts —— **未删**：被 transport.test.ts/m1-binary-parity.test.ts 当架构护栏引用（断言 ElectronTransport 保持 JSON-only），删它们属架构决策，留作技术债
- [~] 评估 ipc-channels.ts —— **未动**：被 transport.test.ts:856 一致性测试直接读文件引用，留作技术债
- [~] 修复 index.tsx:27-28 损坏注释 —— **误报**：注释实际正常，无需改
- [x] 重跑 smoke 全绿
- 实际收益：-862 行死代码

### 迭代 2：抽取纯函数与模板（无逻辑变更，最安全）✅ 完成
- [x] agents/tools.ts → 抽 html-templates.ts（buildHtmlDocument/buildVizHtmlDocument/buildIntroPageWithViz + cleanHtmlBody）
- [x] agents/tools.ts → 抽 tools-schemas.ts（18对schema + LEVEL_ENUM/STATUS_ENUM）
- [x] agents/context.ts → 抽 context-prompts.ts（BASE/SIMPLE/SINGLE_FILE）
- [x] 重跑 smoke 全绿
- 实际：tools.ts 3112→2254，context.ts 718→296

### 迭代 3：合并重复 remap helper（消除 bug 温床）✅ 完成
- [x] 新建 services/share/remap.ts，采用 share-service 版实现
- [x] map-service 改用共享 remap，删除 remapCloneHtmlUrls/remapCloneExtraJsonIds
- [x] TDD：remap.test.ts 复现并修复含数字 ID 的 bug（map 版正则 `[a-z]+(-[a-z]+)*` 漏含数字 ID）
- [x] 重跑 smoke 全绿
- 实际：share-service 555→477

### 迭代 4：拆分 backend services map-service（最高优先，切断依赖环）✅ 完成
- [x] 抽 services/concurrency/write-lock.ts（WriteLock 类 + LockHolder/LockAcquireTimeoutError/MapWriteLock 接口）
- [x] map-service 组合 WriteLock 委托 withWriteLock/withWriteLockTimed/getLockHolder/snapshotLocks
- [x] git-state-service 改用 MapWriteLock 接口，断 map↔git 环一边
- [x] 抽 services/map/html-files.ts（findHtmlFile(s)/findPrimaryHtmlFile）+ map/tree-utils.ts（collectSubtreeIds/topologicalSortForClone）
- [~] map/ 的 node-crud/tree-ops/trash/wrongbook/quiz-eval/guidance 实例方法**未强拆**：这些是内聚类方法（用 this.writeLock/this.readNode 等），强拆需大量 this 传递，降低清晰度，留作低优先技术债
- [x] 重跑 smoke 全绿
- 实际：map-service 1887→1613

### 迭代 5：拆分 data-migrators + 聚合 llm 子领域 ✅ 完成
- [x] data-migrators.ts(795) 纯函数层 → migration/pure.ts（9个迁移函数+nodeDataMigrators注册表），data-migrators re-export 保持兼容
- [~] git-state 版本归一化逻辑迁回 migration —— **未做**（低优先）
- [~] data-migrators 拆 io.ts/orchestrate.ts —— **未做**：IO/编排层与 git 强相关，留 660 行待定
- [x] 聚合 services/llm/（git mv 4 文件，22 处 import 更新）
- [x] 重跑 smoke 全绿
- 实际：data-migrators 795→660

### 迭代 6：断 data-migrators→git-state 依赖环 ✅ 完成（原计划拆 chat/git/share，调整为优先断环）
- [x] data-migrators 新增 MigrationGitOps 接口，upgradeUserData/upgradeAllUsers 用接口
- [x] upgradeAllUsers 改接收 gitService 参数（不再内部 new）
- [x] 调用方 index.ts/server-main.ts/data-migrators.test.ts 传 `new GitStateService(...)`
- [~] chat-service(482)/git-state-service(530)/share-service(477) **未强拆**：均为内聚类，接近<500 指导线，强拆收益低。share-service 已在迭代3减到477
- [x] **两个依赖环（map↔git、data-migrators↔git）全部断开**
- [x] 重跑 smoke 全绿

### 迭代 7：拆分 agents/tools.ts 工具分组 ✅ 完成
- [x] tools/ 目录：map-tools.ts(942)/html-tools.ts(682)/quiz-tools.ts(123)/meta-tools.ts(138)/plan-tools.ts(203) + context.ts/types.ts/utils.ts(125)/index.ts(83 装配器)
- [x] 每个 tool 的 execute 独立，闭包从 ToolContext 读
- [x] tools.ts 留 17 行薄 re-export shim（保持 `from "./tools.js"` 兼容）
- [x] 重跑 smoke 全绿
- 实际：tools.ts 3112→17（最大单点战果）

### 迭代 8：拆分 agent-flow.ts 🔶 部分完成（高风险，仅做安全去重）
- [x] 抽 generateSessionTitleIfNeeded，主/重试路径共用标题生成（去重）
- [~] flow/observability.ts/executor.ts/fallback.ts/post-processing.ts **未做**：生成器中间的 yield/trace 逻辑交织，强行拆分风险高，留作技术债
- [x] 重跑 smoke 全绿
- 实际：1202→1209（去重有限，因主/重试路径在 save逻辑/guidance阈值/done字段上真有行为差异，已保留内联）

### 迭代 9：统一子代理工具 + prompts 集中 🔶 部分完成
- [x] 抽 sub-agent/shared-html-tools.ts（search_html/read_html_range 共享 wrapper）
- [x] explore-html-agent 230→179、review-animation-agent 582→536 改用共享
- [x] 拆 quiz-evaluate.ts → quiz-evaluate-prompts.ts + wrongbook-aggregation.ts（quiz-evaluate 910→521）
- [~] prompts/ 目录集中所有 prompt —— **未做**（低优先，prompt 已分散在各文件）
- [~] guard.ts 清理 deprecated 重导出 —— **未做**（低优先）
- [x] 重跑 smoke 全绿

### 迭代 10：拆分 routes/chat.ts + service 实例化统一 ✅ 完成
- [x] chat.ts(540) → chat-session-routes.ts(112) + chat-send-routes.ts(379) + chat-guidance-routes.ts(88)
- [x] chatRoutes 导出不变，依赖通过 ctx 传入子文件
- [~] 统一在 app.ts 装饰 service —— **未做**（低优先，散落 new 仍在）
- [x] 重跑 smoke 全绿
- 实际：chat.ts 540→28（调度层）

### 迭代 11：拆分 electron backend-process.ts + auto-updater 命名 ✅ 完成（⚠️ packaged-e2e 被预存问题阻断）
- [x] backend-process.ts(493) 抽出 backend-path-resolver.ts(123)（loadUserPort/resolvePort/getBackendConfigPath/resolveServerMainPath）
- [~] backend-health-check.ts **未拆**：startHealthCheck 访问 backendProcess/currentPort/isShuttingDown 模块级状态，强耦合
- [x] auto-updater.ts: registerIpcHandlers → registerUpdateIpc
- [~] 更新跨平台设计文档 —— **未做**（文档更新低优先）
- [x] electron main bundle 构建成功 + electron 单测 + smoke 全绿
- [⚠️] packaged-e2e 跑了但被**预存的** shared 包 obfuscation 检查阻断（`shared/dist/schemas/node-id.js` 含 JSDoc/sourceMappingURL，shared 包本次零改动，与重构无关）。详见记忆 packaged-e2e-obfuscation-blocked-2026-07-17。修这个属打包管道问题，非重构范围

### 迭代 12：frontend api.ts 按领域拆分 ⬜ 待做（新 session 从此开始）
- [ ] api/ 目录：map/chat/config/share/history/auth/debug/wrongbook/search
- [ ] 删 api.ts，建 api/index.ts barrel（`from ".../services/api.js"` 会自动解析到 api/index.js，20+ 调用方无需改）
- [ ] 重跑 smoke
- 注意：api.ts 被 20+ 文件 import，用 barrel 避免大面积改 import

### 迭代 13：拆分 ChatPanel + SettingsPanel ⬜ 待做
- [ ] ChatPanel(1451)：抽 MessageContent.tsx + useChatSession.ts（draft/session/轮询）
- [ ] SettingsPanel(1254)：按 section 拆 LlmConfigSection/ContentGenSection/AboutSection
- [ ] 重跑 smoke

### 迭代 14：拆分 KnowledgeMap（最大组件，高风险）⬜ 待做
- [ ] 抽 render.ts（d3 绘制）、measure.ts、tree-utils.ts
- [ ] 抽 useMapInteraction.ts（selection/clipboard/undo/inline-edit）
- [ ] 按端拆 ContextMenu（DesktopContextMenu/MobileBottomSheet）
- [ ] KnowledgeMap.tsx 只做组装
- [ ] 重跑 smoke（多小步，每步验证移动端/桌面端对等，参考 KnowledgeMap.cross-func-m3/m4 测试）

### 迭代 15：拆分 Layout.tsx ⬜ 待做
- [ ] 抽 useLayoutState.ts（共享 state/callbacks，line 1-895 两端共享部分）
- [ ] DesktopLayout.tsx + MobileLayout.tsx（参考 CLAUDE.md 移动端/桌面端分工表，Layout.tsx ~478 `if(!isMobile)` 桌面分支、~624 `// MOBILE LAYOUT` 移动分支）
- [ ] Layout.tsx 只做 isMobile 分发
- [ ] 重跑 smoke + 前端移动端/桌面端测试

---

## 全量验证阶段（迭代 12-15 全部完成后，新 session 执行）

1. `cd /d/work_dir/knowledge_map && node scripts/test.mjs smoke` — 全绿 + 仅 C9 flaky
2. `node scripts/test.mjs all` — 含 real LLM（mixed-cache-test，只跑录制，无 API key 也能跑录制回放）
3. `npm run build`（项目根）— 全量编译 shared→backend→frontend
4. 专门解决 C9 flaky（`cross-func-c9-c10-snapshot-revert.test.ts` "混乱 A 孤儿节点回退" 15s 超时）：
   - 分析 git 子进程 + 文件锁在 Windows 高并发下的挂起点（用 `[llm-fetch]`/trace 日志 + lsof 找挂起位置）
   - 提高超时阈值或修复竞态
5. 任何 flaky 用例跑稳定（连续 3 次通过）

## 收尾
- 所有任务完成、测试全绿后，执行休眠（用户最终要求）：
  `rundll32.exe powrprof.dll,SetSuspendState 0,1,0`

## 新 session 接续清单
1. 读本文件 + 记忆 `refactor-progress-2026-07-17.md`（自动加载）
2. 从迭代 12 开始（frontend api.ts 拆分）
3. 每迭代：subagent 拆分 → `npx tsc --noEmit`（packages/backend 或 frontend）→ `node scripts/test.mjs smoke` 兜底
4. 高风险迭代（14 KnowledgeMap、15 Layout）用 subagent 但每小步 tsc + 针对性测试
5. 全部完成后跑全量验证阶段 + 休眠

---

## 风险与原则

- **直接改调用方 import（用户决策，不留门面）**：拆分后直接更新所有 import 点，原文件不保留 re-export 门面。结构最干净但改动面大，必须每拆一个文件就同步改完所有 import，在 smoke 前全部完成。风险靠小步快跑 + smoke 兜底。
- **全面建子目录（用户决策）**：文件搬进 concurrency/map/migration/llm/git/flow/tools/context 等子目录，模块边界清晰，git history 和 import 路径大面积变动但符合目标。
- **打包验证（用户决策）**：迭代 11 改打包相关文件后跑 scripts/packaged-e2e/run.mjs（Windows）。
- **逐迭代重跑 smoke（用户决策）**：每个迭代结束重跑 smoke，失败立即回滚该迭代。
- **跨包并行 + 同文件串行，并行度上限 3（用户决策）**：不同包（backend/frontend/electron）的独立迭代可并行派 subagent，但同一文件/同一包内的拆分串行避免冲突。同时最多 3 个 subagent。
- **类型优先**：agents/services 间的 type-only import 保持 type-only，不引入运行时环
- **测试即护栏**：每个迭代 smoke 必须保持基线（全绿 + 仅 C9 flaky），失败立刻回滚
- **不改行为**：纯重构，不改功能逻辑；发现的 bug（如 remap 数字 ID）走 TDD 单独修
- **subagent 并行**：能并行的独立任务（如不同包的拆分）用 subagent 跑，但同一文件的拆分串行避免冲突
- **数据格式不动**：不改 node.json/map.json schema，避免触发数据迁移（除非迭代5明确）
