# 设计文档：轮次完成提示音 + HTML 链接报告

日期：2026-09-21 ｜ 状态：待评审（只调研 + 设计，未改代码）

需求来源：用户要求两个特性——
1. **提示音**：任何需要用户操作的时刻（一轮消息结束，包括正常结束、异常结束、弹 ask user 窗口时）播放提示音，提示"AI 工作完成了"。
2. **HTML 链接报告**：每次修改 HTML 或生成 HTML 后，最终消息报告里把 HTML 链接打印出来方便点击。需调研"加提示词还是通过什么方法搞定"。

---

## 1. 现状调研（实测代码，非推测）

### 1.1 包结构（一句话）

| 包 | 职责 |
|---|---|
| `packages/frontend` | React 聊天面板 / 地图 / PageViewer（双端共用组件 + Desktop/Mobile 两套 Layout） |
| `packages/backend` | Fastify 服务 + Agent 流程（agent-flow、tools、SSE 推送、chat-service 持久化） |
| `packages/shared` | 前后端共享 schema / 工具函数 |
| `packages/electron` | 桌面端壳（主进程 bundle + backend 子进程） |

关键结论：**提示音纯前端即可，双模式（desktop/server）零风险**；HTML 链接涉及前后端一条链（工具 → SSE → 卡片/正文）。

### 1.2 轮次生命周期：前端有唯一收敛点

- `packages/frontend/src/components/ChatPanel/ChatPanel.tsx:453`
  `completeCurrentMessage(reason: "done" | "error" | "stop" | "timeout", …)` —— **所有终态必经**：
  - 正常结束：`onDone` → `completeCurrentMessage("done", …)`（:1151）
  - 异常：`onError` → `completeCurrentMessage("error")`（:1214/:1218），SSE 截断恢复失败同理（:687）
  - 用户 Stop / editMode 打断 → `"stop"`（:502/:538）；ask 轮询超时 → `"timeout"`（:633/:642）
- SSE 回调定义在 `packages/frontend/src/services/transport.ts:21`（onChunk/onDone/onError），`http-transport.ts` 另有"流截断无 done 事件"的兜底路径（已有测试锁定其行为，不可误触）。
- **ask_user 弹窗点**：`onToolCallStart`（ChatPanel.tsx:1238）`data.tool_name === "ask_user"` → `setPendingAsk(ask)` → `AskUserCard` 弹窗；回答提交后 `onToolCallEnd` 清卡。另有 SSE 丢失后的"挂起 ask 恢复"路径（:1205 重建卡片）——提示音要覆盖这一路，应挂在 `setPendingAsk(有值)` 语义上，而不只挂在 `onToolCallStart`。
- **无现有音频/通知基础设施**：`Audio|Notification|sound|beep` 全包 grep 零命中（除注释外）。无设置项可复用，需要新加（可选）。

### 1.3 HTML 链接链路：已通 80%，断在两处

标准 URL 格式：`/api/pages/{userId}/{nodeId}/{file}`。

| 环节 | 文件 | 状态 |
|---|---|---|
| 工具产出 link | `map-tools.ts:202/229`（create_node 带 html）、`:749/:761`（update 系）→ `result.data = { html_file, link }` ✅ | 正常 |
| 工具产出 link | `html-tools.ts:505/522`（edit_html）→ `data: { filename, url }` ❌ | **键名不一致，link 丢失** |
| SSE 透传 + 持久化 | `agent-flow.ts:1324` `link: toolOutput?.data?.link`，同值进 `toPersistedToolResult`（:1337） | 只认 `data.link`，edit_html 的 `data.url` 到此丢失 → 工具卡片无链接 |
| 工具卡片渲染 | ChatPanel.tsx:1725-1726 `link → onOpenPage(link, tr.display)` → PageViewer tab 内打开 ✅ | 正常（edit 卡片因上游丢失而无链可点） |
| 正文链接渲染 | `MessageContent.tsx:28/158` `appPagePathOf()` 拦截正文中的 `/api/pages/…`（兼容模型复制的绝对 URL），走 `onOpenPage` 站内打开；另有 `#kw-settings` / `#kw-manual--` 预处理先例（:79-88，ReactMarkdown 会清空非标准协议 href，只能用 hash 中转——**HTML 链接是标准 path，无此坑**）✅ | 正常，有测试 `MessageContent.page-link.test.tsx` |
| 模型侧指令 | `context-prompts.ts` 全文 grep"终态回复必须贴链接"零命中；`map-tools.ts:115` 的 create_node 描述只字未提回复带链接 | **缺失**；模型偶尔自发从 tool result 复制 URL（MessageContent 注释证实"时有时无"） |
| 既有正面先例 | `learning-tools.ts:453/602` diagnose 工具：description 明写"成功时把链接发给用户"，display 直接给出 markdown `[点击打开摸底测验]({quizLink})`；`meta-tools.ts:61` lookup_manual 同理（`[📖 XXX](manual://page_id)`）——**"要链接就得在工具侧明示"已被证明有效**，本需求照抄此口径 | 可复用 |
| 工具卡片局限 | `ToolResultCard.tsx` 有 link 则显示"查看详情 →"（经 onLinkClick 应用内打开），但用户可关工具卡片（`showToolCards` 开关）→ **正文链接不可被工具卡片替代**，B1 追加仍有必要 | 约束 |
| 页面不自动弹出 | `useLayoutState.ts:402-461` `needsRefresh` 机制：工具执行后只标脏显示刷新横幅，不自动重载/打开页面 | 符合预期（本次只做"可点击"，不做"自动弹出"） |

所以"用户点不到 HTML 链接"有两个根因，按确定性排序：
- **R1（确定性 bug）**：edit_html 的 link 在 SSE 层被丢弃（`url` vs `link` 键名不一致）。修完则**工具卡片上就有可点击链接**，解决一半问题。
- **R2（概率性缺失）**：模型正文经常不带链接。纯靠提示词不可靠，必须有确定性兜底（见 §2.2）。

---

## 2. 设计

### 2.1 功能 1：轮次完成提示音

**触发点（3 个，覆盖用户全部诉求），全部在前端：**

| # | 触发语义 | 挂点 | 说明 |
|---|---|---|---|
| T1 | 一轮消息结束（正常 + 异常） | `completeCurrentMessage` 内，`reason === "done" / "error" / "timeout"` | 单点收敛，含 SSE 断流恢复路径；桌面/移动共用 ChatPanel，一次实现两端生效 |
| T2 | ask_user 需要用户操作 | `pendingAsk` 从空 → 有值时（`onToolCallStart` 的 `setPendingAsk` + :1209 的恢复路径统一覆盖） | 区别于 T1：turn 还没结束，但需要用户看屏幕 |
| T3 | 用户主动 Stop | `reason === "stop"` | **已决策：不响**（静默） |

**实现方式：WebAudio 合成短音，无音频文件。**
- 新建 `packages/frontend/src/utils/notifySound.ts`（或 `hooks/useNotifySound`）：用 `AudioContext` + Oscillator 合成 ~0.6s 双音（如 A5→E6），零资源文件、零打包体积、Electron（Chrome 132）+ 浏览器通用。对比：mp3/wav 文件要进 `extraResources`/`asarUnpack`，踩"Electron 打包编码红线"，坚决不用。
- 播放策略 best-effort：浏览器自动播放策略要求用户手势后才能 `resume()` AudioContext；**首次发送消息的 click 本身就是手势，可在 handleSend 中 resume**，解锁失败静默跳过（绝不报错、不阻塞主流程）。
- 辅助手段（同样零成本）：`document.title` 闪烁（如 `(1) AI 已完成`，当前仅 `index.tsx:38` 一次性设置标题，无闪烁逻辑），后台 tab 切回来时可见；与声音共用同一触发点。
- 去抖：1s 内多次触发只响一次（连续 ask + done 的常见序列）；重挂载恢复 (`:837` 复建卡片）误响需守卫——**仅本次 turn 新到的 `tool_call_start` 才响**（记已响 call_id/ask_id）。
- 开关：**默认打开**（已决策），设置页或聊天面板右上角小喇叭可关；`UserConfig.content_gen`（shared `schemas/config.ts:48-80`）加字段需走数据版本迁移（重）；**先放前端 `usePersistedState`（localStorage，如现有 `showToolCards` 键模式，ChatPanel L242），零后端改动**，后续再考虑进 UserConfig；i18n 文案需同步三语（有 parity 测试约束）。
- 测试：vitest 单测 mock AudioContext 断言 T1/T2 调用 + 去抖；手动验证清单（前台/后台 tab、正常/异常/ask 三场景）。

**后端时序补充**（提示音语义的正确性依据）：`POST /api/chat/:userId`（`chat-send-routes.ts:30`）→ 锁内 `for await executeAgentFlow` 推送 `text/tool_call_start/tool_call_end/error/done`；**异常也保证 `error + done(error:true)` 双事件**（`agent-flow.ts:1992-1993`），所以 T1 挂在 done 语义上不会漏异常；ask_user 靠 `pendingAskMap` 内存挂起（`ask-user-tool.ts`），turn 不结束不断流，前端 `GET pending-ask` 取真 ask_id 后 `POST ask-response` 唤醒同 turn 续跑——故 T2 必须独立于 T1。轮询恢复路径（SSE 丢失后 `startPollingForAssistantReply` 收尾，`:657` 的 `completeCurrentMessage("done", undefined, true)`）不经过 onDone，T1 若挂 onDone 需同步覆盖该点，或直接挂 `completeCurrentMessage` 按 reason 过滤。

**不选方案**：系统 Notification API（需权限申请，打扰感强，Electron 还要主进程配合）、后端推音频（传输层无意义）、第三方音效库（引入依赖无必要）。

### 2.2 功能 2：HTML 链接报告（结论：提示词不够，必须"修复 + 提示词 + 确定性追加"三件套）

| 层 | 改动 | 性质 | 说明 |
|---|---|---|---|
| B0 | `html-tools.ts:522` `data: { filename, url }` → 改为 `{ filename, link: url }`（与 create/update 对齐；保留 `url` 别名则更稳，transports 只读 `link`） | **bug 修复（前置）** | 修完 edit 工具卡片即恢复可点击链接；`tools.test.ts:130/472` 已断言 `data.link` 存在，可先写失败测试复现（TDD routine） |
| A | 提示词强化：`context-prompts.ts` 或各工具 description 加一句——"生成/修改 HTML 后，在最终回复末尾附上 `📄 [查看页面](<tool result 的 link>)`，每个页面一行" | 辅助第一道 | 成本最低，但**单独不可靠**（模型可能吞掉/改写 URL、历史已证明时有时无），只做"让模型先自己带"，兜底靠 B1 |
| B1（推荐核心） | **后端确定性追加**：turn 收尾组装最终回复时，若本轮 tool_results 含 link（`data.link` 经 B0 全链路打通后）且 assistant 正文尚未包含该 URL（pathname 归一化比较，兼容绝对 URL），则追加 `📄 [查看页面](url)` 行 | 确定性兜底 | 一次实现覆盖双模式 + 双端 + sessions 历史持久化；前端 `MessageContent` 已有拦截，追加的 markdown 链接自动变站内 PageViewer 打开，无需前端改动 |
| C（备选，不推荐单做） | 前端 `onDone` 后处理追加 | 同 B1 效果但只影响展示层，历史重放/多端对齐要重复逻辑；且 B0 修完后工具卡片本就可点，正文无链时用户仍有入口 | 仅当后端追加遇到持久化格式顾虑时启用 |

细节：
- 去重：追加前检查正文是否已含该 link（比较 pathname，忽略 host/query 差异）；多页面逐行列出（取 tool_results 里所有 status=success 且有 link 的项，去重）。
- viz 子页：**只列主 HTML**（已决策：viz 功能已废弃、实际已不存在，无需考虑）。
- 追加位置实现候选（实现时二选一，需看收尾代码实际结构）：`agent-flow.ts` 最终文本落定处，或 `chat-service.ts` 持久化前。要求：**只改落定后处理，不碰流式 chunk**（最终文本是 LLM streamText 原样透出、text-delta 直接 yield，避免打断 SSE；追加文本会进 session 存档与 trace，属预期行为）。
- 新链接必须用标准 `/api/pages/…` 格式，**绝不发明新协议**（ReactMarkdown 会清空非标准协议 href，只能走 `#kw-*` 中转；绝对 URL 亦可，`appPagePathOf` 会归一化 pathname，但优先相对路径）。
- 测试：mock 用例（edit 后正文无链 → 断言追加恰好一行；已有链接 → 不重复；多页 → 多行；失败工具的 link 不追加）+ 真实 LLM 抽查 1~2 例（`test-real/` 新用例，模糊断言含链接）。

---

## 3. 改动清单（实现时）

- 前端：新增 `utils/notifySound.ts` + ChatPanel T1/T2 两处调用 + 开关（可选）+ 单测；不碰 transport/SSE。
- 后端：`html-tools.ts` 键名对齐（B0）+ turn 收尾追加逻辑（B1）+ `context-prompts.ts`/工具描述一句话（A）+ mock 单测；不碰数据 schema（无 migrator 需求）。
- shared：如追加模板前后端复用则放 shared，否则不动。
- 打包/跨平台：无新增资源、无新依赖，不触发打包验证；但改了 agent-flow 共享逻辑需走 smoke（backend manifest），改 ChatPanel 需 frontend smoke。

---

## 4. 用户决策（2026-09-21 已确认）

- **Q1**：用户主动点 Stop 打断时**不响**（`reason === "stop"` 静默）。
- **Q2**：提示音**默认打开**（开关仍要做，默认 ON，`usePersistedState` 持久化）。
- **Q3**：**只列主页面**——viz 子页功能已废弃、实际已不存在，无需考虑。

---

## 5. 实现记录（2026-09-21 HTML 链接已落地，第二步 commit 待 push）

- **B0**：`html-tools.ts` edit 成功返回 `data: { filename, link }`（原 `url` 无人消费，直接改名）。TDD：先在 `tools.test.ts` 加失败测试（红）→ 改代码（绿）。
- **B1**：新文件 `agents/page-link-appendix.ts`（`buildPageLinkAppendix` 纯函数：仅 success 卡片、仅 `/api/pages/` 主页面、跳 viz、正文 pathname 去重、label 消毒截断 40 字符）+ `page-link-appendix.test.ts`（12 单测 + 3 `runAgentFlow` mock 端到端：持久化文本与 SSE text 事件都补链、已有链不重复、纯文本轮不动）。接线点：`agent-flow.ts` mid-stream 错误折叠之后、persist 之前，追加段同时 `yield { type: "text" }` 让 live 前端同步看到；只走正常完成分支（abort/重试分支不动）。
- **A**：`create_node` / `update_node` / `edit_html` description 各加一句终态贴链接指引（`link` 照抄工具结果、不要改写 URL）。只动 toolsHash、systemHash 全不变（已对照验证）。
- **金标重 bake**：`skill-assembly-order.test.ts`（`M9_DUMP_ORDER=1`）+ `skill-assembly-canary.test.ts`（`M9_DUMP_GOLDEN=1`）按文件内既有流程重 bake；交叉自洽已验（首步==S1/S4、batch run2==S5、learning run2==S3、recap run2==S0/S7）。另：工具定义变化会使既有 real-LLM 录制 hash 失效（按仓库惯例后续 `test:real:record` 重录，mock 套件不受影响）。
- 修插曲：edit_html description 是模板字符串，A 初版误用反引号导致 `页面标题 is not defined`（S8/S9 红），已改用无反引号措辞。
