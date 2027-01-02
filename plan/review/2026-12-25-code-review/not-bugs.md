# Not-Bugs（已证伪记录）

按编号分节。每条记录：怀疑什么、如何验证、为何证明不是问题、代码证据。

## N-001 `compact` 路由中的 `requestSharedSettingsTarget(req)` 未被使用

- 怀疑：`packages/backend/src/routes/chat-session-routes.ts:143` 取了 `const target = requestSharedSettingsTarget(req);` 但随后用 `scopedConfig?.dirKey ?? userId` 作为 `configUserId`，是否在“共享设置”场景解析错用户配置？
- 验证：对照同一提交前的既有路由 `packages/backend/src/routes/chat-send-routes.ts:141-143`：聊天发送路由也使用 `scopedConfig = mapScopeOf(req) ? requestConfigService(req) : null; configService = scopedConfig?.service ?? ctx.configService; settingsKey = scopedConfig?.dirKey ?? userId;`，然后 `resolveSessionEffectiveLlm(configService, chatService, { configUserId: settingsKey, chatUserId: userId, sessionId })`。compact 路由的取法与 chat-send 完全一致。`requestConfigService(req)` 内部已经通过 `requestSharedSettingsTarget(req)` 解析（`request-scope.ts:70-79`），因此 `target` 只是冗余局部变量。
- 结论：行为与主聊天路径一致，不存在配置解析错误；仅有一个未使用变量（不阻断编译）。**not-bug（代码异味）**。

## N-002 配置 V16/V17 的连接级 `proxy_url` 迁移是否会丢模型代理

- 怀疑：`5dee9a03` 将 `CURRENT_CONFIG_VERSION` 从 16 提到 18 并删除连接级 `LlmConnectionSchema.proxy_url`；旧配置（V16 连接形态、V17 seed 错盖版本号、V15 及更早的 legacy 单 LLM 形态）迁移后代理配置是否丢失？
- 验证：
  - 读 `packages/backend/src/services/migration/llm-connections.ts`：`migrateConnectionProxyToModels` 对每个连接把非空连接级 `proxy_url` 复制到其所有**没有模型级 `proxy_url`** 的模型，并移除连接级字段；`upgradeConnectionConfig` 对 `_version === 16` 直接走该迁移，对 `_version === 17` 先 `safeParse` 连接形态，失败再回退 legacy 单 LLM 转换；legacy 转换（`legacyConnection`）会把单 LLM 的 `proxy_url` 放进唯一模型。`isLegacyConnectionSettings` 覆盖 `_version < 18` 的整数版本。
  - 既有测试：`packages/backend/src/services/llm-connections.test.ts` 的 `V${version} 连接级 proxy_url 迁移到各模型（已有模型级代理保留）`（遍历 V16/V17）、`V15 legacy proxy_url 迁移到该配置唯一模型的模型级代理`；`packages/shared/src/schemas/config.test.ts:289-349` 覆盖模型级 proxy 合并与导出文件 v2→v3（`upgradeLlmConnectionFile`），断言连接级字段不再落库、已有模型级值保留。
- 结论：迁移在代码与测试上都覆盖了怀疑场景（V16/V17/V15、已有模型级代理优先），未发现丢失路径。**not-bug**。
- 备注：复用既有测试，未新写测试。C-001 门禁的完整 pre-commit 日志（`data/logs/review/2026-12-25-precommit-compact-fix.log`）中 `backend:precommit` 的 `V16 连接级 proxy_url 迁移到各模型`（ok 51）、`V17 连接级 proxy_url 迁移到各模型`（ok 52）、`V15 legacy proxy_url 迁移到该配置唯一模型的模型级代理`（ok 53）均通过；该套件整体失败仅来自 C-006/C-007。

## N-003 手动 `/compact` 与正在运行/排队的会话请求并发

- 怀疑：compact 与 chat 发送可能并发写 session，导致摘要覆盖正在生成的轮次。
- 验证：`chat-session-routes.ts:115` 用 `sessionTurnRegistry.tryClaim(userId, sessionId)` 抢占并持有到 `finally`；`chat-send-routes.ts:103` 用同一个 `sessionTurnRegistry.acquire(...)` 获取整轮租约；路由测试 `packages/backend/src/routes/chat-session-routes.test.ts` 的 `returns a conflict while another session turn owns the lease` 断言持租约时 compact 返回 409 `session-busy`。发布检查点在 `mapService.withWriteLock` 内并再次校验 `current.compaction === expectedPrevious` 与新检查点前缀指纹。
- 结论：并发入口已被同一租约串行化；**not-bug**。（C-001 是“顺序操作被旧检查点卡死”，与此无关。）

## N-004 检查点字段会被会话其它写入路径丢弃？

- 怀疑：新增 `ChatSessionSchema.compaction` 可选字段，现有 `appendMessage`/标题/模型切换等读改写路径是否重建对象导致字段丢失，进而… 实际上若丢失只影响摘要复用，不影响数据完整性。
- 验证：读 `packages/backend/src/services/chat-service.ts`：会话写入路径（如 `createSession`、`storeCompactionCheckpoint`、`appendMessage`、`setSessionModel`、标题更新等）均以 `readSession`（返回 `ChatSessionSchema.parse` 后含 `compaction`）→ 修改 → `ChatSessionSchema.parse` 写回；`storeCompactionCheckpoint` 的测试 `stores a compaction checkpoint without changing chat messages...` 与 `replaces a stale compaction checkpoint...` 证明字段落盘并在重新读取后仍在；`packages/backend/src/test-real/session-compact-p0-real.test.ts` 断言新实例读取后 `compaction` 仍存在。
- 结论：未发现丢失路径。**not-bug**（现有测试覆盖，C-001 回归测试补充了“替换旧检查点”）。

## N-005 `c0c886c2` 工具栏/状态栏被选区卡片挤出可视区

- 怀疑：`57497e2e` 引入可编辑的卡片要求后，待发送卡片高度增加，是否仍会把工具栏/状态栏挤出？该提交在 `ChatPanel.tsx` 给卡片区加 `flexShrink: 1; minHeight: 0` 并补了 e2e/组件测试。
- 验证：读 diff（仅 CSS 属性与注释）与 `ChatPanel.selection-context.test.tsx` 新增用例；`61dadfcf` 之后输入区改为按右侧列高 3/5 封顶、内部滚动。CSS flex 修复方向正确，未发现逻辑回归。
- 结论：**not-bug**（修复本身成立）。

## N-006 V17→V18 迁移对“重复边 / 多父+陈旧 parent”阻断升级（C-010）

- 怀疑：`1863b7cb` 的 `upgradeLegacyTree` 是否漏掉两种旧树边界，导致本可修复的地图无法升级。
- 验证（临时测试，运行后已移除；证据日志 `data/logs/review/2026-12-25-r3-c010-explore.log`）：
  - 重复边：`left.children=["x","x"]` → `planDiskNormalization(..., {upgradeFromV17:true}).status === "blocked"`，issue `DUPLICATE_EDGE x`；
  - 多父 + 陈旧 parent：left/right 都含 x 且 `x.parent="ghost"` → blocked，issue `MULTI_PARENT x`。
- 为何不是问题：V18 迁移契约明确“校验通过后提交版本；迁移失败时保留旧版本并以兼容模式启动”（`docs/数据schema设计/数据格式 兼容升级方案.md`），不会丢数据；且单父节点的陈旧 parent 同样以 `PARENT_MISMATCH` 阻断（同一校验策略，`disk-normalizer.ts`）。`upgradeLegacyTree` 对合法多父（声明 parent 在真实父集合内）与无声明 parent 的多父均会生成软链接，`legacy-upgrade.test.ts` 已覆盖并通过（包含共享节点 `shared-2` 与 `multi-node` 的两父场景）。是否要自动修复不一致旧数据属于产品/迁移契约演进，不是本轮可证实的 bug。
- 结论：**not-bug（预期校验失败；可兼容读取、不丢数据）**。

## N-007 并发核心（journal / lock-manager / process-ownership / recovery）未发现可证实缺陷

- 第 3 轮深读 `1e147b71` 核心实现：`journal.ts` 的 prepare/staging/DECIDED/apply/retry/DONE/清理与 abort 窗口，`lock-manager.ts` 的全局键序、共享/排他、FIFO、超时与 abort、重入上下文，`process-ownership.ts` 的 mkdir+owner.json+死进程回收，`recovery.ts` 的前滚/回滚/隔离/清理。未发现可稳定复现的缺陷；仅登记两处死分支代码异味（C-011，未改）。`chat-service.ts` 的锁/事务改造相关缺陷已作为 C-009 单独证实并修复（提交 `8d457127`）。
- 备注：`map-service.ts` 的 3000+ 行并发改造本轮只读了 `withWriteLock/withWriteLockTimed/withRevisionedWrite/withStableRead/getLockHolder` 与相关入口，未逐条覆盖所有写方法与调用方；`journal.ts` 之外的事务调用方亦未全量核对。留作下一轮 cursor。

## N-008 上下文预算按 UTF-8 字节估算而不是 provider tokenizer

- 怀疑：`chat-context-budget.ts` 字段命名为 `estimated*Tokens`，实际 `estimatedTextTokens` / 工具 schema 大小按 UTF-8 字节计量，是否把本地估计误当作精确 token 数，从而导致错误触发。
- 验证：`packages/backend/src/services/chat-context-budget.test.ts` 的 `counts UTF-8 bytes conservatively instead of dividing character count` 直接断言中文和 emoji 的估算至少覆盖 UTF-8 字节数；预算结果固定 `confidence: "low"`，并由 `complete` 区分已计入的成本范围与 tokenizer 精确度。设计文档/用户手册都明确这只是保守压力估计，供应商 usage 可明显更低。
- 结论：这是明示的本地启发式压力模型，不声称 tokenizer 精确度；触发阈值以此低置信估计作为保守提示，诊断也记录前后估算。未发现代码把该值当 provider usage 或向用户宣称精确。**not-bug（已知估计边界）**。
- 证据运行：dev HEAD `091a01f7` 上聚焦 budget/auto-compaction/summary/route/config 五个测试文件，52/52 通过；完整日志 `data/logs/review/2026-12-26-auto-compaction-focused.log`。

## N-009 图片、未知窗口和不可计价工具会跳过自动压缩

- 怀疑：预算无法完整估算时自动压缩不触发；历史长会话可能仍按旧策略发送并由 provider 拒绝。
- 验证：`chat-context-budget.test.ts` 明确把图片成本标记为 `unpriced-image-input` 并判为 `incomplete-estimate`，未知 context window 与 provider-defined/不可转换的工具 schema 也判不完整；`chat-auto-compaction.test.ts` 的 `makes no summary request for unknown-window/image` 断言零摘要调用，`retains the old truncation fallback...` 验证安全回退。阶段 B 设计和说明书明确“跳过不保证请求不被 provider 拒绝”，硬线错误只在完整估算已知时 fail closed。
- 结论：当前行为与保守设计一致，不猜测图片/token 或 provider 工具成本，也不静默删除图片。**not-bug（明确安全/兼容边界）**。
- 证据运行：同 N-008 的 52/52 定向测试日志。
