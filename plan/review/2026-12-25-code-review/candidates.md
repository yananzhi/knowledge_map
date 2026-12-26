# Candidates（疑点台账）

状态：`open` 待验证 / `confirmed` 已用失败测试证明 / `fixed` 已修复并保留回归测试 / `not-bug` 已证伪（见 not-bugs.md）/ `unconfirmed` 无法稳定判定。

## C-001 已过期的 Compact 检查点会让 `/compact` 永久失败（已修复）

- 来源提交：`5f0b83bd feat(chat): add manual session compaction`（`packages/backend/src/services/chat-service.ts` 的 `storeCompactionCheckpoint`、`packages/backend/src/services/chat-compaction.ts` 的 `prepareCompaction`、`packages/backend/src/routes/chat-session-routes.ts` 的 compact 路由）
- 现象：用户编辑/删除了已被摘要覆盖的历史消息后，`isCompactionValid` 判定旧检查点失效，模型请求退回原始历史（符合设计）；但再次输入 `/compact` 时，`prepareCompaction` 会忽略旧检查点、从全量历史重新生成新检查点，路由随后把**旧检查点**作为 `expectedPrevious` 传给 `storeCompactionCheckpoint`。后者执行：
  ```ts
  if (expectedPrevious && !isCompactionValid(current.messages, expectedPrevious)) return false;
  ```
  因此返回 `false` → 路由 409 `session-changed` → 前端显示“会话压缩失败”。旧检查点仍留在 session 中，之后每次 `/compact` 都重复失败，且界面没有清除检查点的入口。
- 怀疑理由：`prepareCompaction` 明确把无效旧检查点当作“不存在”重新规划，说明设计上允许替换；`storeCompactionCheckpoint` 的这次校验把“旧检查点已失效”误当成“并发变化”。并发安全已由 `current.compaction === expectedPrevious`（乐观并发）和“新检查点指纹覆盖全部被摘要前缀”保证。
- 复现测试：`packages/backend/src/services/chat-service.test.ts` → `replaces a stale compaction checkpoint after a covered message is edited`（5 轮对话 → 首次 compact → 编辑被覆盖消息 → 重新 `prepareCompaction` → `storeCompactionCheckpoint(..., edited.compaction)` 期望 `true`）。
- 红证据：`data/logs/review/2026-12-25-compact-stale-red.log`（`expected: true, actual: false`，`chat-service.test.ts:120`，`# pass 48 / # fail 1`）。
- 修复：`packages/backend/src/services/chat-service.ts` 删除对 `expectedPrevious` 的 `isCompactionValid` 拦截，保留并发等价校验与新检查点指纹校验，并加注释说明语义。
- 绿证据：`data/logs/review/2026-12-25-compact-stale-green.log`（chat-service + chat-compaction + chat-session-routes：65 tests / 65 pass）。
- 门禁：backend build exit 0（`data/logs/review/2026-12-25-backend-build.log`）；完整 smoke PASS 62.9s（`data/logs/review/2026-12-25-smoke-compact-fix.log`）；完整 pre-commit FAIL 315.6s（`data/logs/review/2026-12-25-precommit-compact-fix.log`），失败为环境/既有问题（C-006/C-007），与本改动无关，详见 `refactors.md`。
- 状态：**fixed**，本地提交 `d130abae`（`doc` 分支，未 push）。
- 文档交接：用户手册/使用说明可补“覆盖历史被编辑后再次 `/compact` 会生成新摘要替换旧检查点”；不需要协议/数据版本变更。

## C-002 前端引用卡片无上限，超过 20 张发送必 400（fixed，`b07a6491`）

- 来源：lead 转交的设计文档同步候选；设计文档 `docs/核心交互设计/划选引用与聊天输入区交互设计.md:52` 已注明“前端当前未预先限制卡片数量，这是已知边角（见同步报告未解决项）”。
- 代码事实：
  - 上限：`packages/shared/src/schemas/chat.ts:102` `SELECTION_CONTEXTS_MAX = 20`；`ChatMessageSchema.selection_contexts` 也是 `.max(20)`（同文件 :138）。
  - 后端：`packages/backend/src/routes/chat-send-routes.ts:187-200` 对 `selectionContexts` 数组 `.max(20)` 校验，超过返回 400（`selectionContexts 格式非法` / `selectionContexts 最多 20 条`）。
  - 前端：`packages/frontend/src/components/ChatPanel/ChatPanel.tsx:850-856` 的 `addSelectionToInput` 直接 `[...pendingSelectionsRef.current, nextContext]`，**无任何上限检查**；`canSend`（:2129）只看非空，因此 21 张时发送按钮可用，提交后后端 400。
  - 设计文档明确标注这是未解决边角，不是“服务端兜底即可”的有意取舍；服务端校验只能保护接口，不能阻止用户在 UI 里先积累到失败。
- 判定：**真实 UX 缺陷**（confirmed）。服务端兜底已存在，但前端不提示、不阻止，用户在 21 张时发送得到不友好失败。
- 建议修复（待做，TDD）：在 `addSelectionToInput` 达到 `SELECTION_CONTEXTS_MAX` 时拒绝继续添加并通过状态栏/提示告知（三语 i18n key），或发送前在 `sendMessage` 中给出明确提示；保留后端校验不动。测试：`ChatPanel.selection-context.test.tsx` 新增用例：连续添加 21 张后，卡片数保持 20、发送 payload 仍 ≤20，且出现提示；`i18n-selection-keys.test.ts` 保证三语键对齐。
- 修复（TDD）：`addSelectionToInput` 在达到上限时拒绝添加并提示；`handleSendWithMessage` 合并 pending + 传入卡片后再校验，超限拒绝并保留卡片；三语新增 `selection.cardLimitReached` 并在 `i18n-selection-keys.test.ts` 补键。
- 红证据：`data/logs/review/2026-12-25-selection-cap-red.log`（`expected ... length of 20 but got 21`；1 failed / 7 passed）。
- 绿证据：`data/logs/review/2026-12-25-selection-cap-green.log`（2 files / 12 tests pass）。
- 门禁：frontend build exit 0（`data/logs/review/2026-12-25-frontend-build-selection-cap.log`）；完整 smoke PASS 36.7s（`data/logs/review/2026-12-25-smoke-selection-cap.log`）。
- 状态：**fixed**，本地提交 `b07a6491`（`doc` 分支，未 push）。
- 文档交接：`docs/核心交互设计/划选引用与聊天输入区交互设计.md` 的“上限”/未解决项与 `docs/分析/2026-12-25-设计文档同步报告-界面与内容.md` 第 83 行可更新为“前端已限制并提示”。

## C-003 Compact 生效后 L2 截断整体关闭，长尾可能重新无界增长（unconfirmed / 设计取舍）

- 来源提交：`5f0b83bd`，`packages/backend/src/services/chat-service.ts` `chatStream`：`truncatedHistory = !compacted.checkpointUsed && modelHistory.length > 80 ? slice(-60) : modelHistory`。
- 现象：一旦有效检查点存在，之后的模型请求不再做 80→60 的滑动窗口截断；如果用户长期不再 `/compact`，未覆盖的近期消息可以无限增长（自动压缩尚未实现）。`5f0b83bd` 之前的旧会话在 >80 条时会被截断，行为不可逆地改变。
- 为何未判为 bug：`docs/核心agent设计/会话上下文压缩-Compact使用说明.md` 描述“摘要 + 最近原文”，保留近期原文与 L2 截断互斥有一定设计理由；20 张/图片等场景的截断语义也需产品决定。仅按现状登记，建议后续在自动压缩设计里明确“检查点有效期 + 尾部再截断策略”。
- 状态：**unconfirmed（设计观察）**。

## C-004 Compact 摘要生成 `maxOutputTokens = 2048` 与项目“推理模型下限 4096”规则不一致（unconfirmed / 规则冲突）

- 来源提交：`5f0b83bd`，`packages/backend/src/routes/chat-session-routes.ts:153-163`：`max_tokens: 2_048`、`maxOutputTokens: 2_048`，同时显式 `thinking_mode: "disabled"`、`thinking_effort: "off"`。
- 疑点：CLAUDE.md 规定“任何可能使用推理模型的 LLM 配置，`maxOutputTokens` 不得低于 4096”，简单任务要求禁用思考；本路由同时做了“禁用思考 + 2048”。另外 `SUMMARY_MAX_CHARS = 12_000` 与 2048 输出 token 不匹配，长会话摘要更可能在达到 12k 字符前就 `finishReason=length` 并抛 `compact-summary-truncated`（无重试）。
- 结论：属于规则/产品取舍，不是已复现的确定 bug（多数模型会在 2048 内返回合理长度摘要）；登记待协调者/作者确认是否提高到 4096。状态：**unconfirmed**。

## C-005 `compact` 路由未使用 `requestSharedSettingsTarget(req)` 返回的 target（代码异味，非功能 bug）

- 来源提交：`5f0b83bd`，`packages/backend/src/routes/chat-session-routes.ts:143` `const target = requestSharedSettingsTarget(req);` 未使用；实际使用 `scopedConfig?.dirKey ?? userId`，与 `chat-send-routes.ts:141-143` 现有模式一致。
- 结论：与同仓既有路由一致，仅未清理变量；不是行为 bug。状态：not-bug（记录见 not-bugs.md N-001）。

## C-006 pre-commit 既有失败：`map-tools-quiz-contract.test.ts` 因后台事务与测试清理竞态 `MAP_ISOLATED`（fixed，测试隔离）

- 发现时机：C-001 修复后跑完整 `pre-commit`（`data/logs/review/2026-12-25-precommit-compact-fix.log`）。
- 现象：`packages/backend/src/agents/tools/map-tools-quiz-contract.test.ts` 中 9/18 用例失败（从第 10 个用例起全部 `beforeEach` 抛 `MAP_ISOLATED`）。最早错误是该测试第 9 个用例期间出现 `map-service: map.json not found, initializing default template` → `ensureUserInitialized` 事务 apply 时 `ENOENT ... .kw-concurrency\staging\<tx>\payload\2`，重试后仍失败并将 map 标为 isolated。
- 复现：单独运行 `node --import tsx --test src/agents/tools/map-tools-quiz-contract.test.ts` 同样 9/18 失败（`data/logs/review/2026-12-25-individual-quiz-contract.log`），不是并行测试干扰。
- 初步判断：某次工具调用触发的 fire-and-forget 后台任务（profile reconcile / ensureUserInitialized）在 `afterEach` 删除测试目录后继续运行并启动事务 → 与下一次测试的目录清理/重建竞态。与 C-001/C-002 改动无调用关系，也不在本次 41 个提交的 diff 内（测试文件与后台初始化逻辑来自初始导入；`83ffed12` 只把用例中的 node_type 更新为 page:quiz，见 `git log -- <file>`）。
- 影响：本工作树 `pre-commit` 无法全绿；是测试隔离/后台任务生命周期问题。
- 根因确认（第 2 轮）：`reconcileProfileFireAndForget`（`packages/backend/src/agents/tools/utils.ts`）在 `create_node`/`update_node` 等成功后 fire-and-forget 调 `profileService.reconcileProfile`；测试 `afterEach` 立即删数据目录后，后台 `readFullMap` 在 compat 模式下发现 `map.json` 缺失 → `ensureUserInitialized` 起事务自动重建地图，与下一测试的清理/初始化竞态 → staging payload ENOENT → map isolated。
- 修复（TDD，`drain` 可等待）：`packages/backend/src/agents/tools/utils.ts` 记录所有 fire-and-forget reconcile promise 并新增 `waitForPendingProfileReconciles()`；`map-tools-quiz-contract.test.ts` 的 `afterEach` 先等待后台 reconcile 结束再删目录。断言未放宽、未跳过用例。
  - 红（修复前单独运行）：`data/logs/review/2026-12-25-r2-quiz-contract-alone.log`（9/18 fail）
  - 绿（修复后单独运行）：`data/logs/review/2026-12-25-r2-quiz-contract-drain.log`（18/18 pass）
- 残留观察（非本次范围）：compat 模式下后台 reconcile 的 `readFullMap` 会自动初始化已被删除/不存在的 map；生产环境如果用户删除地图时有 reconcile 在飞，存在“自动重建默认地图”的理论窗口。domain 模式下 `readFullMap` 抛 `MapNotInitializedError`，无此行为。建议产品/并发负责人在后续评估是否让后台 reconcile 跳过缺失地图。
- 状态：**fixed**（测试隔离；无产品语义改动）。

## C-007 pre-commit 既有失败：`debug-routes.test.ts` 的 browser reason 白名单过期（fixed，测试过期）

- 现象：`packages/backend/src/routes/debug-routes.test.ts` 的 `process info exposes browser availability (visual-review precondition)` 断言 reason 只能是 `["playwright-missing","browser-launch-failed"]`，但 `BrowserUnavailableReason` 合法联合已包含 `browser-runtime-missing`（`packages/backend/src/agents/visual-review/browser-availability.ts:31-34`）；本工作树缺少 `vendor/ms-playwright`，端点返回 `browser-runtime-missing` → 断言失败。
- 证据：`data/logs/review/2026-12-25-precommit-compact-fix.log`（`reason 必须是联合成员，实际 browser-runtime-missing`）；`git blame -L 188,196` 指向初始导入 `966150f5`。
- 结论：产品实现正确（fail-closed 并给出运行时缺失提示），测试白名单漏了成员。
- 修复：`packages/backend/src/routes/debug-routes.test.ts` 改为引用 `BROWSER_HINTS`（`browser-availability.ts` 中按 `BrowserUnavailableReason` 完整的 `Record`），用 `Object.hasOwn(BROWSER_HINTS, reason)` 断言，避免今后联合扩员再漂移；未放宽断言（`probing` 态仍禁止带 `reason`）。修复后单测/门禁结果见 `README.md` 第 2 轮门禁。
- 状态：**fixed**（纯测试修复，pre-existing 问题，不属于 41 个提交的 diff）。

## C-008 错题毕业后再次答错不会回到薄弱：代码注释/用户手册与累计口径矛盾（已决策：保持累计；fixed `fce2f738`）

- 发现来源：lead 转交的文档同步发现；非 41 个提交引入（`git blame` 显示 `wrongbook-aggregation.ts` 的 reset 行与 `determineGraduation` 均来自初始导入 `966150f5`；`83ffed12` 仅改了 `page:exercise → page:quiz` 两行）。
- 代码事实：
  - `packages/backend/src/agents/wrongbook-aggregation.ts:104-105`：已有条目遇新错题时 `existingEntry.status = "active"`，注释 `// Re-check graduation since a new wrong answer resets progress`。
  - 紧接着 `determineGraduation`（同文件 :216-232）调用 `computeConceptCorrectCount`（:191-213）对所有后代 `page:quiz` 的 `question_results` 中 `correct_count` **求和**；`quiz-evaluate.ts:314-330` 让 `correct_count` 跨次评估**累计**（答错时保留历史 `correct_count`，只 `wrong_count += 1`）。若总和 ≥3 → 立刻又 `status = "cleared"`。
  - 因此 `status = "active"` 在“历史累计 `correct_count` ≥3”后没有任何持续效果。
- 测试验证（探索性，已按规则从仓库移除，代码见下）：`packages/backend/src/test-cases/67-wrongbook-aggregation` 的初始化方式；预置错题本 `wq-1`（概念“通分”、`wrong_count=3`、`status="cleared"`）与 `quiz-evaluation`（Q1 `correct_count=3, wrong_count=3, is_correct=false`）；传入一次新的错误 `evaluationData` 调 `aggregateWrongbook`。结果：`wrong_count=4`（新错题已记录），`status` 仍为 `"cleared"`。测试通过（证明当前实际行为），日志：`data/logs/review/2026-12-25-r2-wrongbook-regraduation.log`（1/1 pass）。
  - 探索性测试核心断言：
    ```ts
    const nodes = await aggregateWrongbook(USER, EXAM, "math-fraction", evaluationData, "分数", NOW2, mapService);
    const written = await mapService.readWrongbook(USER, nodes[0]!);
    const entry = written!.entries.find((e) => e.concept === "通分")!;
    assert.equal(entry.wrong_count, 4);
    assert.equal(entry.status, "cleared"); // 当前实现：新错题后立即重新 cleared（累计口径）
    ```
  - 说明：要断言“重置进度→active”的测试在当前代码上会红；因涉及产品语义，按 lead 指示不猜测修复、不保留失败测试。
- 文档冲突（本工作树当前内容）：
  - `docs/UI功能设计/考试功能设计.md:144,162`：`cleared = 连续答对 ≥3 次`、“某概念连续答对 ≥3 次则 cleared”。
  - `docs/内容设计/考试数据格式详细设计.md:635`：`cleared = 该概念在各考试中累计做对 ≥3 次`；`:1639`：“correct_count ≥ 3 → cleared。‘连续’定义：不要求同一考试，跨考试累计即可”。
  - `docs/用户手册/07-测验与错题本.md:127-129`：先说“毕业后又做错，条目会重新回到‘薄弱’状态”，紧接着“毕业条件：累计答对次数相加；达到 3 次即毕业”，同段自相矛盾。
- 判断：当前实现 = **累计口径**（与考试数据格式详细设计、`WrongBookEntrySchema` 注释 `correct ≥3 times across exams` 一致）；与 `wrongbook-aggregation.ts` 的 reset 代码注释/赋值及用户手册“再错回薄弱”的表述矛盾。修复涉及产品语义与数据建模，**不能由 Reviewer 擅自定夺**：
  - **方案 A（沿用累计口径，最小改动）**：保持 `determineGraduation` 与 `correct_count` 累计不变；删除 `existingEntry.status = "active"` 及其误导注释（行为零变化）；更新用户手册 07:127/129 为“毕业后再次答错仍保持已掌握（累计答对 ≥3 次后不会再自动回到薄弱）”，并把 `考试功能设计.md` 的“连续”统一成“累计/跨考试累计”。
  - **方案 B（实现“再错回薄弱/连续答对”）**：需要产品定义“连续”的计数重置规则（按概念而非按题？同概念多题如何合并？）并改 `quiz-evaluate` 的 `correct_count` 语义或新增连续计数（涉及 `quiz-evaluation.json` 数据与迁移/兼容），再让 `determineGraduation` 消费；同步三处文档。改动面与数据格式影响明显更大。
  - 建议：若产品真实意图是“毕业后保持已掌握”，选 A 即可（唯一代码改动是删除一行无效赋值+注释，并改文档）；若产品意图是“错题本必须再错即回薄弱”，需先拍板 B 的数据模型（是否重置 `correct_count`、跨考试/多题概念如何累计）再动代码。Reviewer 不建议在未拍板前修改 `quiz-evaluate` 的累计计数。
- 协调者同步（第 3 轮开始）：设计文档 `67ff9ec4` 与用户手册 `b0e9a201` 已按“当前代码=累计口径”更新（考试功能设计改为“累计答对 ≥3 次（当前口径；答错不清零历史 correct_count）”；用户手册 07:128 改为“当前版本中，答错不会清零已经累计的答对次数”；`wrongbook-aggregation.ts` 未动）。Review 记录本身已由 `0b7aa1b8` 收口。
- 产品拍板（第 3 轮）：**保持累计口径，不做“再错回薄弱”**。按方案 A 收尾：
  - 清理 `packages/backend/src/agents/wrongbook-aggregation.ts`：删除无效的 `existingEntry.status = "active"` 与误导性的“resets progress”注释，改为说明累计口径（新错题不清零历史 `correct_count`，已 cleared 条目由毕业判定跳过）。
  - 新增回归测试 `packages/backend/src/test-cases/67-wrongbook-aggregation/67-wrongbook-aggregation.test.ts` → `cumulative graduation: a cleared entry stays cleared after a new wrong answer`（预置 cleared 条目 + correct_count=3，再聚合一次错题：`wrong_count` 3→4、`wrong_records` 2、`status` 仍 `cleared`）。既有测试未覆盖该路径，故新增。
  - 边界说明：若 cleared 条目的累计 correct_count < 3（只能来自手工编辑/评估被删等异常数据），旧实现会在新错题时经 `status=active` + 重算降回 active；清理后 cleared 条目由毕业判定跳过、保持 cleared。正常流程（cleared 只由累计 ≥3 产生）行为不变，这是累计口径下的一致行为。
  - 本地提交 `fce2f738`；完整 smoke/pre-commit 日志见 refactors.md 第 3 轮（smoke PASS 41.8s、pre-commit PASS 278.7s）。
- 状态：**fixed（产品决定累计口径；协作文档 `67ff9ec4`/`b0e9a201` 已更新；代码清理提交 `fce2f738`）**。

## C-009 `ChatService.readSession` 懒回填写盘不持会话锁，可能覆盖并发写入（fixed，`8d457127`）

- 来源：第 2 轮复查 `1e147b71` 时在 `packages/backend/src/services/chat-service.ts` 发现；`1e147b71` 把会话写入收口到 `sessionMutationLock` + journal（appendMessage/updateSessionTitle/setSessionModel/deleteSession/archiveSession/storeCompactionCheckpoint），但 `readSession` 的懒回填路径（当前 `chat-service.ts:401-403`）仍是：先读文件 → 在内存补 `id/status` 或 `map_id` → `writeSessionFileAtomic` 直接覆盖，未持 `sessionMutationLock`。
- 怀疑：读侧回填与并发 mutation 交错时（读后、回填写前，另一个 append/compact/title 写入完成），回填会用旧快照覆盖新消息/新检查点/新标题。回填只会发生在老文件缺 `id/status` 或 `map_id` 时（一次性），窗口较窄。
- 取证（第 3 轮，可控注入）：临时在测试中替换 `ChatService` 实例的私有 `writeSessionFileAtomic` 为可暂停版本（只暂停第一次 backfill 写），暂停期间调用 `appendOrUpdateMessage` 追加新消息，再放行旧 backfill 写。
  - 红：`data/logs/review/2026-12-25-r3-c009-red.log`（`chat-service.test.ts` 50 tests：49 pass / 1 fail；失败断言 `a concurrently appended message must survive the lazy backfill`，新消息被旧快照覆盖丢失）。
  - 绿：`data/logs/review/2026-12-25-r3-c009-green.log`（50/50 pass）。
- 修复（提交 `8d457127`）：`chat-service.ts` 抽出只读解析的 `loadSession`（含 flags）；公开 `readSession` 需要回填时在 `withSessionMutationLock` 内重新读取并写回；已持会话锁的 5 个 mutation（storeCompactionCheckpoint / appendOrUpdateMessage / updateSessionTitle / setSessionModel / updateLastLlmRoute）改用 `loadSessionForMutation`，由各自写事务持久化解析/回填后的字段，避免重入锁死锁。回归测试：`chat-service.test.ts` 的 `lazy backfill cannot overwrite a concurrently appended message`。
- 说明：这是既有结构问题（非 1e147b71 新引入），本轮按 TDD 修复；完整门禁见 refactors.md 第 3 轮。
- 状态：**fixed**。

## C-010 V17→V18 旧树迁移对“重复边 / 陈旧 parent 的多父节点”会阻断升级（结论：not-bug / 预期校验失败）

- 来源：`1863b7cb` 新增 `packages/backend/src/services/migration/legacy-tree-v18.ts` 的 `upgradeLegacyTree`，以及 `disk-normalizer.ts` 的 V17 分支。
- 代码事实：
  - `upgradeLegacyTree` 只有在 `parents.size > 1 && parents.size === placements.length` 时才为多父节点创建软链接；若同一父节点重复列出同一子节点（`placements.length > parents.size`）会 `continue`，后续 `planDiskNormalization` 报 `DUPLICATE_EDGE`/`MULTI_PARENT` → blocked → `migrateV17ToV18` 抛错 → 保留旧版本/兼容模式。
  - 若多父节点自带的 `parent` 字段指向一个不在实际父集合里的值（陈旧 parent），`primary = declared`，`parents.has(primary)` 为 false → `continue`，同样会 blocked（而单父场景的 PARENT_MISMATCH 也是阻断）。
- 影响：不会丢数据（迁移失败保留旧版本、兼容模式可读），但这类旧地图会一直无法升级到 V18/domain 模式，需要人工修数据或后续补充自动修复。现有 `legacy-upgrade.test.ts` 覆盖了正常多父、双父+声明一致、孤儿/环/坏 id 阻断，但未覆盖“重复边”和“多父+陈旧 parent”。
- 第 3 轮确定性复现（临时测试，已删除）：`planDiskNormalization(root, mapDir, { upgradeFromV17: true })`
  - 重复边（`left.children = ["x","x"]`）→ `status: "blocked"`，issues `[DUPLICATE_EDGE x]`；
  - 多父+陈旧 `parent`（left/right 都含 x，x.parent="ghost"）→ `status: "blocked"`，issues `[MULTI_PARENT x]`；
  - 证据日志：`data/logs/review/2026-12-25-r3-c010-explore.log`（2/2 pass，打印两种 blocked 输出）。
- 结论：**不是 bug，是有意的校验失败**。设计约定“校验通过后提交版本；迁移失败时保留旧版本并以兼容模式启动”，且单父节点的陈旧 parent 也会以 `PARENT_MISMATCH` 阻断（同一策略）；这两种输入属于不一致的旧数据，不丢数据、可兼容读取，只是不会自动升级到 V18/domain。若产品希望旧地图尽量自动修复（去重/按读序选主父），需要单独拍板并扩展迁移契约；本轮不擅自改。`retireLegacyNormalizationIsolation` 的旧 normalizer 隔离退役已由 `legacy-upgrade.test.ts`（`upgrades V17 before serving the old map...`）覆盖，未发现缺陷。
- 状态：**not-bug（预期校验失败；可选产品演进而非缺陷）**。

## C-011 并发核心代码异味：`appliedSteps` 两分支相同 / `outcome` 三元两分支相同（观察，未修）

- 来源：第 3 轮深读 `1e147b71` 的 `packages/backend/src/services/concurrency/journal.ts:482-486`（`if (result === "applied") appliedSteps += 1; else appliedSteps += 1;`）与 `lock-manager.ts:232-234`（`outcome = err instanceof DeadContextError ? "error" : "error"`）。
- 判断：纯冗余/死分支，无行为差异；按“纯风格改动不做”本轮不修，登记供后续顺手清理。`journal.ts`/`lock-manager.ts`/`process-ownership.ts`/`recovery.ts` 的核心路径本轮未发现可证实 bug。
- 状态：**not-bug（代码异味观察）**。
