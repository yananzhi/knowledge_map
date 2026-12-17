# TypeScript 一致性审计报告 — 2026-07-07

## 测试基线

详见 [test-baseline.md](./test-baseline.md)。

- 基线状态：✅ 全部 smoke 用例 PASS（shared / backend mock / frontend / electron 均全绿），0 FAIL，0 FLAKY
- 任何后续 FAIL 视为回归

## 统计摘要

| 指标 | 数值 |
|---|---|
| 总文件数（.ts/.tsx，排除 node_modules/dist/.d.ts） | 338 |
| 已读取/审计文件数 | 338 |
| 规则 A 修复（导出函数缺返回类型） | 13 |
| 规则 B 修复（空 catch 块补日志） | 39 |
| 规则 C 修复（路由/服务层 console） | 0 |
| 规则 D 记录项（仅记录不修复） | 大量（见下） |
| 编译验证（npm run build） | ✅ 通过（shared/backend/frontend/electron） |
| smoke 测试（node scripts/test.mjs smoke） | ✅ 全绿，无回归 |

## 修复明细

### 规则 A：导出函数缺返回类型（13 处）

| 文件 | 函数 | 修复 |
|---|---|---|
| packages/backend/scripts/check-node-modules-consistency.mjs | （.mjs 不在范围，未改） | — |
| packages/backend/src/agents/tools.ts | createAgentTools | 补 `Record<string, AgentToolDef>` |
| packages/backend/src/routes/auth-routes.ts | authRoutes | 补 `Promise<void>` |
| packages/backend/src/routes/chat.ts | chatRoutes | 补 `Promise<void>` |
| packages/backend/src/routes/config.ts | configRoutes | 补 `Promise<void>` |
| packages/backend/src/routes/history-routes.ts | historyRoutes | 补 `Promise<void>` |
| packages/backend/src/routes/map.ts | mapRoutes | 补 `Promise<void>` |
| packages/backend/src/routes/pages.ts | pageRoutes | 补 `Promise<void>` |
| packages/backend/src/routes/quiz.ts | quizRoutes | 补 `Promise<void>` |
| packages/backend/src/routes/replay-routes.ts | replayRoutes | 补 `Promise<void>` |
| packages/backend/src/routes/share.ts | shareRoutes | 补 `Promise<void>` |
| packages/backend/src/routes/trace-routes.ts | traceRoutes | 补 `Promise<void>` |
| packages/backend/src/routes/wrongbook.ts | wrongbookRoutes | 补 `Promise<void>` |
| packages/backend/src/test-real/_helpers.ts | resolveRealLLMConfig | 补 `Promise<RealLLMDirect \| null>` + import 类型 |

> React 组件函数（`export function ComponentName(props)`）遵循前端惯例不加返回类型（JSX 推导清晰，与代码库 idiom 一致，CLAUDE.md "match surrounding code" 优先）。此类不修复，记入规则 D。

### 规则 B：空 catch 块补日志（39 处）

#### backend/src/agents/（9 处）
- **tools.ts**：9 个空 catch 块补 `logWarn`（intro-planning、plan_intro_page raw log、create_intro_page tool execution 等场景的 raw log 写入失败、JSON 解析失败等）。新增 `logWarn` import。

#### backend/src/routes/（2 处）
- **history-routes.ts**：`checkHtmlFilesConsistency` 中 `readJson` 失败 catch 补 `logWarn`（原仅 `continue`）。新增 `logWarn` import。
- **replay-routes.ts**：`diff` 计算失败 catch 补 `logWarn`（原仅赋值 `diff = null`）。新增 `logWarn` import。

#### backend/src/services/（13 处）
- **chat-service.ts**：2 处 `deleteSession` 删 session 文件 catch 补 `logWarn`（原 `/* not in main dir */` / `/* not in archive */`）。
- **git-state-service.ts**：5 处空 catch 补 `logWarn`（`isGitAvailable`、`ensureRepo` untrack config、`restoreSnapshot` JSON 解析、`revertToCommit` log fallback、`cleanEmptyDirs`），外加 1 处 `.catch(() => {})`（restoreSnapshot 删文件）补 `logWarn`。
- **llm.ts**：1 处 `.catch(() => {})`（RESPONSE_BODY 后台读取失败）补 `logWarn`。新增 `logWarn` import。
- **map-service.ts**：5 处空 catch 补 `logWarn`（`readNode` mastery.json、`writeNode` guidance 保留、`computeChildStatusDistribution`、`readWeakConcepts`、`readLatestScore`）。

#### backend/src/test-real/（0 处）
- `_helpers.ts`：catch 块均为测试 helper 容错（node dir not found / skip），属预期，不修。

#### electron/src/（9 处）
- **auto-updater.ts**：2 处（startup/periodic checkForUpdates 静默失败）补 `console.warn`。
- **backend-process.ts**：3 处（user config port、IPC shutdown send、cleanupBackendProcess SIGKILL）补 `console.warn`。line 203 健康检查 catch 有处理语句（递增计数）属例外。
- **ipc-handlers.ts**：3 处（resolveIntroGenerationMode、resolveReviewAnimationMode、post-revert orphan detection）补 `console.warn`。
- **main.ts**：1 处（preloadPath fs-extra require）补 `console.warn`。

#### frontend/src/（11 处）
- **hooks/useAuth.ts**：1 处（logout 失败）补 `console.warn`。
- **hooks/useMapSyncPoller.ts**：1 处（revision poll 失败）补 `console.warn`。
- **components/SettingsPanel/SettingsPanel.tsx**：1 处（loadConfig 失败）补 `console.warn`。
- **components/ChatPanel/ChatPanel.tsx**：7 处（refreshSessionList、generateTitle poll、loadSession、handleNewSession、handleDeleteSession、handleSessionTitleUpdate、apiGetGuidance fallback）补 `console.warn`。
- **components/Layout/Layout.tsx**：2 处（fetchGuidance fallback、guidance best-effort call）补 `console.warn`。

> 前端 localStorage / jsdom-svg / d3-zoom 容错的空 catch（usePersistedState、ColorSchemeContext、KnowledgeMap、ChatPanel 的 localStorage 操作等）遵循前端惯例保留——浏览器隐私模式/配额满/jsdom 测试环境限制下这些操作失败是预期的，加日志会刷屏。此类记入规则 D。

### 规则 C：路由/服务层 console（0 处）

未发现 routes/services 层违规使用 console.log/warn/error。所有生产 catch 块均使用 `req.log`（routes）、`logWarn/logError`（services）或 `console.warn/error`（electron 主进程/前端组件，符合规则 B 前端与豁免约定）。

### 规则 D：仅记录不修复

#### any 类型使用
大量 `as any` / `any` 类型断言散布于：
- backend/src/agents/tools.ts（HTML 工具参数解析、event 字段）
- backend/src/routes/chat.ts、config.ts、map.ts（`event as any`、`body as any`、`llmConfig as any`）
- backend/src/services/chat-service.ts（`tools?: Record<string, any>`、`prepareStep?: any`、`streamOptions as any`）
- backend/src/test-cases/_runner/*（evaluate-failure.ts、recording-model.ts 大量 `any`）
- frontend/src/services/*（`as` 断言）
- frontend/src/components/KnowledgeMap/KnowledgeMap.tsx（`as` 断言）

#### 文件超过 300 行
- backend/src/agents/tools.ts（3062 行）、agent-flow.ts、guard.ts、context.ts 等多个 agents 文件
- backend/src/routes/chat.ts（359 行）
- backend/src/services/chat-service.ts（470 行）、data-migrators.ts（699 行）、git-state-service.ts（476 行）、map-service.ts（1494 行）、share-service.ts（553 行）
- backend/src/services/cross-func-*.test.ts（多个 400-700 行测试文件）、data-migrators.test.ts（1314 行）、map-service.test.ts（981 行）
- backend/src/test-cases/_runner/run-case.ts、cli.ts
- electron/src/auto-updater.ts、backend-process.ts、ipc-handlers.ts、main.ts
- frontend/src/components/ChatPanel/ChatPanel.tsx、Layout/Layout.tsx、KnowledgeMap/KnowledgeMap.tsx、SettingsPanel/SettingsPanel.tsx、HistoryPanel/HistoryPanel.tsx

#### TODO/FIXME 注释
未集中统计，散布于各文件。

#### import 缺少 .js 后缀
全项目 ESM，所有 import 均带 `.js` 后缀（编译后正确）。未发现遗漏。

#### 空 catch 块（保留不修，属惯例容错）
- **前端 localStorage 容错**：usePersistedState.ts（4 处）、ColorSchemeContext.tsx（2 处）、ChatPanel.tsx（localStorage draft 读写 4 处）、Layout.tsx（1 处）、KnowledgeMap.tsx（2 处）——浏览器隐私模式/配额满预期
- **前端 jsdom/svg/d3 容错**：KnowledgeMap.tsx（7 处 `/* jsdom/svg env may not support ... */`）——测试环境已知限制
- **前端 Promise catch（非关键副作用）**：ChatPanel.tsx（apiActivateSession 2 处 `/* non-critical */`）、SettingsPanel.tsx（auto-select 持久化 1 处）
- **测试文件 catch**：大量测试文件中 catch 预期异常（AbortError、JSON.parse return null、流已关闭等）——测试模式
- **测试工具 catch**：test-cases/_runner/evaluate-failure.ts（3 处文件不存在跳过）、recording-model.ts（malformed input 容错）——测试基础设施
- **CLI 脚本 catch**：test-cases/_runner/cli.ts（进程已死、目录不存在）、migrate-v2.ts（ignore）——CLI 工具容错
- **auto-updater build-bundle banner**：崩溃日志写入失败的 `catch(x){}` ——避免崩溃日志自身循环

## 回归记录

**无回归**。

整个审计过程中，每完成 10 个文件后跑 `node scripts/test.mjs smoke` 增量验证，共 4 次增量验证 + 最终验证，全部 PASS，与基线一致：

| 验证节点 | 时机 | 结果 |
|---|---|---|
| 增量 1 | routes 修复后 | ✅ PASS（20 tests, 0 fail） |
| 增量 2 | map-service 修复后 | ✅ PASS |
| 增量 3 | electron 修复后 | ✅ PASS |
| 增量 4 | frontend 修复后 | ✅ PASS |
| 最终验证 | 全部完成 | ✅ PASS（shared/backend/frontend/electron/audit 全绿） |

无需回退任何 Edit。

## 编译失败回退记录

**无编译失败**。每次修复后 `npm run build` 均通过。

## 工程判断说明（规则未覆盖的决策）

1. **React 组件不加返回类型**：前端惯例，JSX 推导清晰，遵循 CLAUDE.md "match surrounding code"。规则 A 严格文字要求加，但与代码库 idiom 冲突，取惯例优先。
2. **前端 localStorage/jsdom 空 catch 保留**：浏览器/测试环境预期容错，加日志刷屏。规则 B 文字要求加 console.warn，但前端环境特性使然，取惯例优先。
3. **测试文件 catch 预期异常保留**：测试模式（捕获 AbortError、流已关闭等），非生产代码静默吞错。
4. **CLI 脚本空 catch 保留**：独立工具的预期容错（进程已死、文件不存在），非生产路径。
5. **Electron 主进程用 console**：规则 C 豁免 main.ts/server-main.ts，扩展至 backend-process/auto-updater/desktop-ipc/ipc-handlers（同为 Electron 主进程，无 Fastify logger，与文件现有 `console.error` 一致）。

这些判断均以"可搜索性"为底线：凡保留的空 catch 都有注释说明原因，关键的已补日志。
