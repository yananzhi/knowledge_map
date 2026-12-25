# 自动 Compact：阶段 B 执行与验收

## Context

在主工作树 dev 实现，阶段 A 的预算诊断已提交为 `7f0c6503`。本阶段接通默认关闭的全局开关及新用户回合的自动压缩，保留手动命令。后续阶段另行评估同轮工具投影和持续状态，不混入本阶段。

## 实现边界

- 模型窗口采用当前有效模型的 `context_window_tokens`；未知/非法窗口、输出预留不合理、未计价工具或图片输入均不据此自动整理。
- 文本及可序列化工具 JSON 使用保守 UTF-8 字节估计，明确这是本地压力估计，不声称与 provider tokenizer 相同。工具先由 AI SDK `asSchema` 转为 JSON Schema，不计 execute 函数。设窗口 W、输出预留 O，安全余量 S=max(1024, ceil(W×5%))，输入预算 I=W-O-S；软线 floor(I×80%)，硬线 I。图片、未知窗口或不可计价工具跳过自动摘要，沿用既有有效 checkpoint / 80 条以上保留最近 60 条的投影。
- 在旧 80/60 截断之前检查有效投影；新用户回合冻结 session 和本轮首消息边界，保留最近两个完成回合及当前回合。Skill 续接、降级重试、后台唤醒不重复触发。
- 手动/自动共用摘要规则、边界及条件发布；摘要无工具、辅助低档位、120 秒总时限、最大输出 2048 tokens、一次尝试且不重试。新摘要及包裹实际变短才发布。摘要自身过大无法送入已知窗口时明确拒绝，不盲目出站。
- 正常压力下摘要失败回退旧投影；本地估计已超硬预算而无法减到预算内时返回明确错误，禁止无工具整轮重试。用户取消时中止、不发布、不发主请求。
- 发布在短会话锁/原子文件事务及 Git workspace gate 内重读校验；摘要阶段不持文件锁。保持 lease 与现有普通聊天互斥；新追加尾部不丢失。
- 全局开关属于独立版本化 config（18→19），迁移保留连接 ID、凭证、模型与语言，缺省关闭；不改变 node/map/mastery 数据版本。旧客户端仅改语言不应重置开关。
- 记录 `auto_compaction` 自动尝试结果、稳定 reason/outcome、覆盖边界、前后估计和 usage，事件不记录摘要正文、provider 原始错误正文或凭证。已有原始 LLM 调试通道独立于此事件。
- 当前 UI 只有全局开关、保存等待/失败回退及现有手动命令状态；自动持续进度、最近时间和覆盖范围显示后续再补，不在本阶段宣称已提供。

## 改动清单与关键文件

1. `chat-context-budget.ts`：完整文本/工具压力模型与不确定原因；`chat-compaction.ts`：完整回合切点和本轮保护。
2. 独立摘要/自动协调服务：生成、验证、取消、条件发布、trace；`ChatService` 只组装投影与连接调用。
3. `agent-flow.ts`、`chat-send-routes.ts`：冻结本轮边界和持有的 session lease，仅正常 run1 opt-in；预算错误不降级重跑。
4. config schema/migrator/service/route、SettingsPanel 与三语文案：专用开关更新接口，保存失败还原 UI。
5. 纯函数、服务、API、设置 UI 测试；真实模型自动路径与前端 E2E；更新说明文档和本执行结果。

## 验收用例（先设计、再执行）

| 用例 | 验到哪 | 不验哪 |
| --- | --- | --- |
| 真实模型：开启→触发→持久化→重开续答→关闭失效 | 隔离 session 里早期指纹 `ORCHID-5831`、目标 node ID、未完成要求及近期事实。只发一次新问题让生产自动路径总结；检查原消息不变、checkpoint 生效、主模型能回指纹和近期事实。关闭后增长历史不产生新 checkpoint。 | 不要求摘要字句固定，不声称所有 provider 的 token 都准确。 |
| UI 真后端真模型 | 设置页默认关闭、开启落盘，长会话发送触发自动路径；刷新后开关/检查点存在，关闭后不再触发。桌面/移动共用组件可操作。 | 不验 Electron 打包产物，本阶段未改打包代码。 |
| 失败/取消/竞态补充 | 空/截断/错误/不减量、timeout、取消、前缀改写、回滚、并行手动压缩、尾部追加；旧 checkpoint 不受损、取消不发主请求、超预算不盲目重跑。 | 边界允许确定性 mock 外部模型，不能代替以上真模型验收。 |
| 预算/迁移/关闭 | 阈值边界、工具 Zod→JSON、大中文/emoji、图片/未知窗口跳过、18→19 保留原设置、旧语言更新不重置开关。关闭和短历史都零摘要调用。 | 不做同轮 tool-call/result 裁剪。 |

## 验证与提交

固定 Node v20.19.1，PATH 同步指向其 npm 10，测试进程设 `CODEBUDDY_SAFE_DELETE_ENABLED=0`。完整日志保存在 data/logs/，不删除、不只保留尾部。先按 shared→backend→frontend 编译，跑定向与真实模型；然后 smoke、pre-commit 全绿才提交阶段 B。后续改动需重跑门禁再提交。仅本地提交，不做分支同步或 push。

## 执行结果

- 阶段 A：已提交 `7f0c6503`。阶段 B：代码、定向回归、真实主流程、构建、smoke 和 pre-commit 均通过；已在 dev 本地提交，未 push。

| 验证 | 结果 | 验到哪 / 不验哪 |
| --- | --- | --- |
| 后端真实模型 | 1/1 通过，15.6 秒，OpenCode Go DeepSeek v4.1 Flash。 | 开启→自动触发→原消息不变→检查点持久化→重新实例化续答→关闭后增长历史不产生新检查点；续答保留 `ORCHID-5831`、`math-orchid`、“紫色清单”和 `RECENT-MINT-274`。直接走生产 ChatService 自动路径，不代替 HTTP/认证/完整工具型 Agent 验收。 |
| UI 真后端真模型 | attempt3 1/1 通过，31.4 秒；完整日志 `data/logs/auto-compaction-ui-real-attempt3.log`。 | 真后端、真认证、vendor Chromium：默认关→开→发送触发→原 12 条历史不变→刷新仍开→关→增长历史重发 checkpoint 不变→刷新仍关。UI 验触发、落盘及开关闭环；事实续答由后端真实用例覆盖，不验 Electron 打包产物、全手机浏览器或尚未实现的持续状态。 |
| AgentFlow / context 定向回归 | 72/72 通过。 | 补充运行路径与上下文行为验证；mock 不代替真实模型语义验收。 |
| 服务定向回归 | 68/68 通过。 | 预算、完整回合、摘要失败/取消、发布和竞态边界；不验所有 provider 的窗口或 token 精度。 |
| 配置 / UI 定向测试 | 后端 16/16、前端 85/85 通过。 | 18→19 缺省关闭，保留连接 ID/凭证/模型/语言，旧语言 PUT 不复位；当前用户、pending 防重、失败回退及错误可见，桌面/移动共用组件、桌面 HTTP 基址；不代替浏览器真实闭环。 |
| 编译 | shared→backend→frontend 已通过，日志 `data/logs/auto-compaction-final-build-v2.log`。 | 未运行 Electron 安装包端到端启动。 |
| smoke | 通过，35.5 秒；日志 `data/logs/auto-compaction-final-smoke-v2.log`。 | 覆盖仓库既有 smoke 集合。 |
| pre-commit | 通过，246.6 秒；backend 183.2 秒、frontend 58.5 秒；日志 `data/logs/auto-compaction-final-precommit-v2.log`。 首轮曾在 `map-tools-quiz-contract.test.ts` 出现间歇失败，根因是 test 9 的真实后台 profile reconcile 尚在使用 journal staging 时，`afterEach` 删除测试目录。夹具现跟踪并 drain 真实 Promise 后再清理；修复后 standalone 连续 5 次 18/18，最终完整 pre-commit 也全绿。 | 这是稳定回归夹具修复；保留真实 reconcile、既有断言和隔离行为，没有 sleep、skip 或放宽断言。 |

### 真实用例的容量边界

fixture 将本地 `context_window_tokens` 人为设为 220000、输出预留设为 4096，以稳定触发本地压力。此为触发路径与摘要接续验收，不校准 provider 真实上下文容量或 tokenizer。一次 UI 摘要 provider usage 为输入 36792、输出 53；主请求本地输入估计由 240982 降到 56035。字节估计明显保守，不得据此宣称 token 估算精准。

真实测试只在独立目录创建数据，读取既有真实连接供调用，不改用户应用数据根；完整日志保留 `data/logs/`，真实隔离目录按测试说明保留。

### 可复跑命令

项目根 PowerShell；会产生真实模型用量。需要用户应用配置中有名为 `OpenCode Go deepseek` 的可读连接，可用 `KW_AUTO_COMPACT_CONFIG_SOURCE` 指定读取来源，不把凭证写入命令或日志。

```powershell
$env:PATH = "$env:LOCALAPPDATA\nvm\v20.19.1;" + $env:PATH
$env:CODEBUDDY_SAFE_DELETE_ENABLED = "0"
node --version # 必须 v20.19.1
npm --version  # 必须 10.x
$env:KW_AUTO_COMPACT_REAL = "1"
node --import tsx --test packages/backend/src/test-real/session-auto-compact-real.test.ts
npm run test:e2e -w @knowledge-world/frontend -- --config e2e/playwright-auto-compaction.config.ts
```

后端真实用例未设 `KW_AUTO_COMPACT_REAL=1` 时 skip，不算验收通过。专用 Playwright 配置拉起隔离后端/前端、启用真模型，使用工程内 `vendor/ms-playwright`；不走默认 E2E 的 Mock LLM setup。

### 已知边界和后续事项

- 同轮 AI SDK 多步工具循环的运行时 tool-call/result 膨胀仍未处理，后续单独设计和验收。
- 自动持续进度、最近压缩时间和覆盖范围 UI 后续补齐；本阶段只交付设置开关及保存反馈。
- 原有 `SessionTurnRegistry` 以 `userId + sessionId` 索引，未含物理数据根。V1 中 `userId` 为 mapId，不同数据空间若有相同 mapId 和导入 session ID，可能错误共享 busy/queue。会话文件锁含绝对路径，配置 scope 解析独立正确。本阶段记录既有碰撞边界，不扩大为 registry 改造。
- 稳定回归夹具修复：`map-tools-quiz-contract.test.ts` 的元数据 `update_node` 会 fire-and-forget 启动真实 ProfileService reconcile。测试原先在 Promise 未结束时删除同一 TEST_DIR，导致 staging `payload/1` 消失；修复只在测试层追踪并 drain 该真实 Promise。根目录 4 次与 backend cwd 1 次共 5 次独立运行均 18/18，失败前基线为 1/3 偶发并出现后续 MAP_ISOLATED；无生产逻辑变更。
- 手动与自动的使用说明、当前预算策略和诚实验收边界已更新到 `docs/核心agent设计/会话上下文压缩-Compact使用说明.md` 和 `会话自动压缩设计分析.md`。
