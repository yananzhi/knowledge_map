# 基础设施收尾 + 子 Agent → 父 Agent 通知调研（2026-09-17）

> 用户策略（2026-09-17 定）：**先把所有基础设施（= 代码层支持：定制 Skill、拆分 Skill 的能力）做完，
> 再进入大动作阶段——人为拆分与优化系统 Skill / 用户 Skill。**
>
> 本文回答两件事：① 用户提出的"子 Agent 完成以后通知父 Agent，实际好像没通知"到底断在哪；
> ② 按上述策略，基础设施还差哪些才能开拆。

---

## 0. 结论先行

1. **"通知"断在后台 batch 这一路，不是全部子 Agent。** 同步子 Agent（explore/review/page-gen/animation-gen）
   的结果**有**回给调用方（tool result）；orchestrator 也**确实**在 Plan/Review 唤醒父 LLM。
   真正断的是：**主 Agent 调 `start_batch` 之后 turn 终结，批次在后台跑完没有任何通路回来。**
2. **根因是 Skill 文本承诺与实现脱节**：`packages/backend/skills/batch/SKILL.md:18` 写着
   "收尾时汇总失败清单给用户"，但这句话**没有触发者**——用户必须自己再问一句。
3. 唯一存在的"终态回推会话"机制（`prebuild-followup`）**只覆盖 learning-plan 预构建路径，且只在有失败时**才发声。
4. 实施方案分两步：**先做纯消息回推（零 LLM 成本、复用已就绪的前端轮询）**；
   再做"受控唤醒父 Agent"（需先定触发条件/写锁/abort 三问）。

---

## 1. 调研：七条"子 → 父"通路逐一取证

| # | 通路 | 设计承诺 | 实现状态 | 证据 |
|---|---|---|---|---|
| 1 | 同步子 Agent → 调用方 | 结果回填 | ✅ 通 | `sub-agent/dispatch-child-tool.ts:268` `await runSubAgent(childInput)`；`:278` 回填 result |
| 2 | Orchestrator → planner turn（Plan） | §2.3 唤醒父 LLM | ✅ 通（**仅 Debug 可见**） | `orchestrator.ts:638` `runPlannerTurn("plan")` |
| 3 | Orchestrator → planner turn（Review / retry 后再审） | §2.3 唤醒父 LLM | ✅ 通（**仅 Debug 可见**） | `orchestrator.ts:735`、`:777`；再次 review 循环 `:756-780` |
| 4 | `request_review` 深审子 Agent → planner | 派 review 深审 | ✅ 通 | `orchestration-tools.ts:374-460` 建 review 子任务挂 childIds → 派发 → 全终态 → 再 review |
| 5 | 子 Agent 异常 → 父 | 失败可见 | ✅ 通 | `dispatch-child-tool.ts:269-276` catch → `status:"failed"` + report |
| 6 | **后台 batch 终态 → 主 Agent（父 Agent）** | — | ❌ **断** | 见 §2 |
| 7 | **后台 batch 终态 → 用户会话** | SKILL.md 承诺汇报 | 🟡 **仅 prebuild 且仅失败** | 见 §2 |

> 通路 2/3/4 的"仅 Debug 可见"是**有意设计**（`planner-turn.ts:8`、设计文档 §2.3 可见性边界），
> 不是 bug：用户在主界面看"子 agent 跑到哪了"，"父 LLM 怎么想的"留给 Debug。

---

## 2. 断点取证（通路 6 / 7）

### 2.1 通路 6：后台 batch 终态 → 主 Agent ❌

- `background-batch.ts:76-98`：`runOrchestrator(...)` **fire-and-forget**，`.then(undefined, err => logWarn(...))`
  —— 失败只记日志，**成功路径没有任何回调给调用方**。
- `startBatchJob` 返回 `{batchId, traceId}` → `batch-job-tools.ts` 的 `start_batch` 立即返回 tool result
  → 主 Agent run2 收尾 → **turn 结束**。
- orchestrator 到终态时确实发事件：`orchestrator.ts:842`（completed）、`:891`（failed）
  `input.onProgress?.({ type: "batch_done", ... })`。
  但这个 `onProgress` 是 **turn 内的同步回调**，由 `batch-job-tools` 转成 SSE 下发；
  **turn 已结束 ⇒ 无人消费**（SSE 流早关了）。
- 此后全代码库**没有任何机制**再唤醒主 Agent。已核对：`grep 通知 packages/backend/src` 命中 15 处，
  全部是 `dispatch_pending`（工具→orchestrator）与 `S11 通知前端`（orchestrator→SSE）两类，**没有一类是 batch→父 Agent**。

### 2.2 通路 7：后台 batch 终态 → 用户会话 🟡

- `prebuild-followup.ts:88-128` `handlePrebuildBatchDone`：
  - `:100` **`if (failed.length === 0) return;`** —— 全成功**不打扰**。
  - `:117` 有失败才 `chatService.appendMessage(role:"assistant", content:"预构建收尾：N 页成功，M 页失败：…")`。
- 接线点只有两处：`prebuild-runner.ts:90`、`resume.ts:226` —— **都是 learning-plan 预构建路径**。
- 用户在主对话里说"把这几页都建好"走的是通用 batch（`batch-job-tools.ts` start_batch），
  **不经过 `prebuild-runner`**，因此**没有任何终态消息回推**。

### 2.3 前端侧：有轮询，但只更面板不动 Agent ✅/❌

- ✅ `ChatPanel.tsx:685` `startPollingBatchProgress` 每 3s 轮询 `/api/batches/:userId/:batchId` 到终态，
  驱动 `BatchProgressPanel` 走完 pending→running→completed。
- ❌ 但它**只更新面板**（`ChatPanel.batch-poll.test.tsx` 断言终态后停止轮询），**不触发任何 Agent turn、不写消息**。
- ⚠️ 另注：轮询上限 `MAX_POLL_ATTEMPTS = 200`（~10min），超长批次面板会静默停更（`ChatPanel.tsx:693`）。

### 2.4 根因一句话

> **Skill 文本承诺了一条不存在的链路。**
> `skills/batch/SKILL.md:18`："启动后先回用户一句'已在后台生成'，不要干等。……**收尾时汇总失败清单给用户**。"
> —— "收尾"这件事在本轮 turn 之外，而**代码层没有任何"收尾触发者"**。

这与 `plan/Agent核心流程重构/终轮后遗留缺口执行计划.md:18` 记的
"Skill 后台 detached；前端无 query 轮询"是同一族缺口：**前端侧后来补了（A 项轮询），Agent 侧从没补**。

---

## 3. 实施意见：三个方案

### 方案 1（推荐先做）：终态回推会话消息 —— "通知用户 + 下轮喂给 Agent"

**做法**：给 `StartBatchJobArgs` 加 `onTerminal?: (r: {batchId, status, summary}) => void | Promise<void>`，
由 `batch-job-tools.ts` 注入一个**通用** followup（仿 `createPrebuildFollowup`，但**不限于 prebuild、不限失败**），
终态时 `chatService.appendMessage(parentSessionId, { role:"assistant", content: 汇总 })`。

- **零 LLM 调用**，不抢 Agent 写锁的语义（只追加消息）。
- **前端零改动**：`useChatSyncPoller`（`packages/frontend/src/hooks/useChatSyncPoller.ts`）+
  `GET /api/chat/:userId/revision`（`chat-session-routes.ts:28`）已就绪，revision 变化即拉新消息，
  **消息会自己出现在聊天流里**。
- 主 Agent 下一轮读会话历史时自然看到这条汇总 ⇒ 也算"父 Agent 被通知"（延迟一轮）。
- 需处理：
  1. **与 prebuild 路径去重**（别对同一批次双报）；
  2. **幂等水位**：进程重启后 `resume` 收敛可能重复回推（`resume.ts:183` 注释已记这个坑），
     需仿 prebuild sidecar 记"已上报"标记；
  3. **相邻 assistant 消息**：终态消息可能紧跟本 turn 收尾的 assistant 消息，要确认前端渲染与
     "trailing user message = streaming" 启发式不受影响（prebuild 路径已是同形态，风险低但需断言）；
  4. **取消路径**：纯取消不算失败，复用 `CANCEL_TASK_REPORT` 前缀过滤（`background-batch.ts:149`）。

### 方案 2：受控唤醒父 Agent（自动起 follow-up turn）

**做法**：终态时构造合成 user 消息（如"[系统] 后台批量任务已完成，请 query_batch 汇总结果"）→ 走 `executeAgentFlow`。

- 优点：真正自动收尾（汇总 + 主动问是否修复失败页），不只是"留个便条"。
- 必须先回答三问：
  1. **触发条件**：该 session 是否 idle（`services/debug/active-turn-registry.ts` 可判）？用户正在对话时必须退化为方案 1。
  2. **写锁策略**：与用户 turn 抢 per-user 写锁的优先级（排队 / 放弃）。
  3. **abort 归属**：用户点"停止"是否连带终止这个后台 turn。
- 另：turn 从后台发起 ⇒ 前端无 SSE 订阅，中间流式内容看不到（靠 `useChatSyncPoller` 轮询只看到最终消息）。
- 建议**作为方案 1 的第二步单独一刀**，先把方案 1 的"消息落地"做出来，方案 2 才有可读的上下文。

### 方案 3（长期，不做）：通用事件通知通道

Orchestrator / 各 Skill 产出的事件统一成 session 通知（带优先级 / 合并 / 节流 / 水位）。
与"全面 Skill 化"Phase 6 平台化出口同向，但现在没有必要——先证明方案 1 的形态够用。

### 推荐

**方案 1 立即做**（修承诺违约、零 LLM 成本、复用已就绪前端轮询）；**方案 2 单独排期**（先定三问）。

---

## 4. 实施计划

### S-N1：通用 batch 终态回推（方案 1）

| 文件 | 改动 |
|---|---|
| `agents/orchestrator/background-batch.ts` | `StartBatchJobArgs` + `onTerminal`；`runOrchestrator(...)` 的 `.then` 成功分支调用它 |
| `agents/orchestrator/batch-followup.ts`（新建） | 通用终态汇总（成功/失败/取消三态）+ 上报水位（防重复） |
| `agents/orchestrator/batch-job-tools.ts` | `start_batch` 注入 followup（`deps` 已有 `defaultParentSessionId`，需加 `chatService`） |
| `agents/prebuild-followup.ts` | 与通用路径去重（prebuild 批次交由哪条路负责，二选一，写死） |

**测试（TDD，先红）**：
1. mock：batch 终态 → 会话多一条 assistant 消息（成功 / 有失败 / 纯取消 三态）。
2. 幂等：resume 收敛不重复追加（同批次二次终态只上报一次）。
3. 取消：纯取消批次不报"失败清单"。
4. prebuild 去重：prebuild 批次只发一条（不双报）。
5. 前端：`useChatSyncPoller` 拉到新 revision → 拉新消息（补一条 batch 场景）。

**重录影响**：**零**（不碰提示词、不碰工具集）。

### S-N2：受控唤醒父 Agent（方案 2）

前置调研（写码前完成）：`active-turn-registry` 的 idle 判定 API、per-user 写锁入口、内部 turn 入口是否需新函数。
设计三问定稿 → 再实施。测试：idle → 起 turn；非 idle → 退化为仅消息；用户 abort 不影响。

---

## 5. 放回全局：基础设施收尾总清单

按用户策略（先把代码层支持做完），剩余基础设施分四块：

### A. 子 Agent / 后台任务通知（本文）
- S-N1 通用终态回推（方案 1）
- S-N2 受控唤醒父 Agent（方案 2）

### B. Skill 装配表泛化（Q6）
- B1 `SkillBatchWiring.loadLearningTools / loadBridgeTools` 布尔 flag → `skillName → toolLoader` 装配表
  （`tools/index.ts:192-198`）。
- B2 `agent-flow.ts:687-689` 的 run2-batch 硬编码 `Object.assign(rawTools, makeBatchJobTools(...))` 一并查表化。
- B3 **"加一个 Skill"的触点收敛**：现状要动 3 处——
  `agent-flow.ts:546-556`（注册）+ `tools/index.ts:189-211`（`ensureRegisteredSkill`）+ `delegation.ts:18`（优先级）。
  目标：`skills/<name>/definition.ts` + 声明式 registry，主循环零改动（对应 `1. 目标.md` 判成标准）。
- **红线**：工具集与顺序**逐字节不变**（`tools/tool-order-snapshot.test.ts` 是现状锁）⇒ **零重录**。

### C. 用户 Skill 定制（Q4）
- C1 存储 / rank 覆盖 / 跨用户隔离 / 热加载：**已就绪**（M4 + M5）。
- C2 服务层 + 路由 CRUD（list / read / create / update / delete）+ 保存前校验
  （复用 `file-source.ts` 的 `parseSkillMarkdown`，非法直接拒）。
- C3 `SettingsPanel` 新增 Skills Section（来源 ts-builtin/project-file/user-file、rank、是否生效、编辑/新建/删除）。
- C4 **禁用/开关语义（需决策）**：不做（Skills 恒全量注册）/ 支持 `disabled` 列表（registry 跳过 + manifest 少一行）。
- C5 **用户 Skill 与导入导出（ZIP）的关系（需决策）**：不进包 / 进包并做安全审查（用户文件是任意文本，导入即注入提示词）。
- **重录影响**：零（用户 Skill 是运行时数据，不进基线）。

### D. 拆分 Skill 所需的形态支持（Q1 / Q3）
- D1 `SkillDefinition` 增加**声明式工具装配**字段（Skill 自带"激活后载哪些工具"的声明）——
  这是"拆 Skill 不碰主循环"的真正关键，也是 B1/B2 的归宿。
- D2 **子代理 spec 与 Skill 合并**（Q3 二选一）：`sub-agent/review-spec.ts` ~105 行与 review Skill 候选是同一知识，
  现在分两处、改一处漏一处（`2. 现状.md` §5 结论）。
- D3 零工具 Skill 与带引擎 Skill 的统一形态（recap 已证零工具可行）。
- ⚠️ D 会动提示词 ⇒ **重录必须等 D 全做完一次性收口**（对齐用户 2026-09-17 选定的重录策略）。

---

## 6. 建议开工顺序

1. **S-N1**（修承诺违约，独立可交付，零重录）
2. **B1+B2+B3**（装配表泛化，零重录，为拆 Skill 铺路）
3. **C2+C3**（用户 Skill 可管理；C4/C5 两个决策点先拍板）
4. **D1**（声明式工具装配，收口 B）
5. 然后进入大动作阶段：**人工拆 Skill**（html-authoring → quiz → review → map-organize，`2. 现状.md` §8.3 优先级）
