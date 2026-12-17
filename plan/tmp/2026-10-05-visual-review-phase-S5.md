# S5 状态记录 — 开关门禁 + 设置页 UI（**部分完成，范围经核实后收窄**）

> Phase: **S5** ｜ 日期：2026-10-05 ｜ 工作树：`D:\work_dir\kw_tmp_worktree`
> **状态：🟡 部分完成**。设置页 UI（S5.4/5.5/5.6）✅ + D1 管道 ✅；
> **S5.1~S5.3 经核实对本架构不适用**（见 §2）。尚未归档为通过。

---

## 1. 范围与状态

| ID | 任务 | 状态 |
|---|---|---|
| **S5.1** | 层① 提示词门：`SkillRunEnv` 加 `visualReviewMode` | ⚪ **不适用**（见 §2） |
| **S5.2** | 层② 主 Agent 工具门 | ⚪ **不适用**（见 §2） |
| **S5.3** | 层③ 子 agent 工具门 | ⚪ **不适用**（见 §2） |
| **S5.4** | 设置页：三态开关 + 模型选择器（D-5） | ✅ 完成（13 用例） |
| **S5.5** | i18n 三语言 | ✅ 完成（各 13 键） |
| **S5.6** | `review_animation_mode="off"` 置灰 + 解释（D-3） | ✅ 完成 |
| **D1** | 批量路径组合根注入 | 🟡 **管道已通，注入点待补**（见 §3） |

---

## 2. ⚠️ S5.1~S5.3「三层门禁」为什么不适用（**经代码核实**）

主设计 §18.7 把门禁设计成三层：**① 提示词变体 ② 主 Agent 工具门 ③ 子 agent 工具门**。
那个设计**预设视觉审核是一个"工具"**（模型可主动调用，所以要"把工具删掉"来实现关闭）。

**但实际实现是"后置钩子"，不是工具**：
- 全仓 grep `visual_review|visualReview|run_visual` **在 `agents/tools/` 下零命中** ⇒ 根本不存在这个工具
- `agent-flow` 在 agent loop **之后**调用 `input.visualReview(...)`（S4.1）；
  开关判定全在 `hook.ts` 的 `decideHook` 里，**任何拦截都发生在启 chromium / 调 LLM 之前**

⇒ ② ③ 两层**没有对应物**；① 也不是"门"，而是"要不要把意图声明写进提示词"，
那本质上是 **S6（意图声明）** 的内容。

**这不是偷工减料，而是架构收敛后的必然结果**：门禁从"三处分散"变成"一处集中"
（`decideHook` 纯函数 + `runCritic` 的能力门），**更容易验证**——
`hook.ts` 的 D1 维度用例已经覆盖了 9 种门禁形态。

> 若后续真的引入"让模型主动调用视觉审核"的工具形态，那三层门禁才需要补回来。

---

## 3. D1 批量注入：管道已通，只差最后一行

**已完成**：
- `OrchestratorInput` 新增 `visualReview?`（`orchestrator/types.ts`）
- `buildToolCtx()` 把它透传进 `OrchestrationToolContext`（`orchestrator.ts:281`）
- `planner-turn.ts` 用 `{...toolCtx}` 展开 ⇒ 自动传到派发处
- orchestrator 侧的调用点（S4.2）已在 `writeBatch` 之后逐节点调用、异常只留痕不改终态

**待补**：在批量入口把实现注入进去。入口只有两处：
- `agents/orchestrator/background-batch.ts:138`
- `agents/orchestrator/unified-batch.ts:129`

两处都已能拿到 `dataDir` / `userId`，需要：
1. 把 `chat-send-routes.ts` 里的 `buildVisualReviewHook` 抽成**可复用模块**
   （建议 `agents/visual-review/pipeline/build-hook.ts`，签名 `(userId, dataDir, configService, log) => Hook | undefined`）
2. 两个入口各注入一次（与主 Agent 路径**共用同一实现**，避免两份门禁逻辑漂移）

**验证方式**：mock 下注入一个返回非空文本的 `visualReview`，断言该文本出现在
`task.result.report` / `subtask_end.reportSummary` 里（S4 审查的 #3 就是"返回值被丢掉"）。

---

## 4. S5.4 实现要点（已完成部分）

- **三态开关** `data-testid="visual-review-mode-{off,auto,always}"`
  - 文案用 **`settings.visualReview_*`**（不检查/按需检查/每次检查），**不复用** `settings.off/auto/always`
  - `reviewMode === "off"` 时三档 `disabled` + 解释文案（S5.6 / 决策 D-3）
- **模型选择器** `data-testid="visual-review-llm-select"`
  - 候选 = `llms` 里 **`vision === true`** 的项（与后端能力门**同口径**；`undefined` = 未知，后端也会跳过）
  - 排序保证确定性；首项空值 = 「自动挑选」
  - 无候选 ⇒ `data-testid="visual-review-no-model"` **明示**，不给空下拉框
  - 视觉审核关闭 / 动画关闭时**不显示**选择器
- **`handleSetVisualReview(mode, llm)`**：**一次 PUT 带全部 6 个 content_gen 字段**
  （后端是全量替换，少传一个就重置成默认值 —— S0 审查抓到的静默重置 bug）
- 提示文案带 `data-testid="visual-review-hint"`（供测试当"配置已加载"标志，见 §5 坑 4）

### 4.1 顺带修的一处可测性问题
LLM 列表行的 vision 徽标原先拼在行文本里，既有用例用 `getByText(/图片/)` **模糊匹配**——
面板里任何别处提到"图片"都会让它误命中多个元素。
已给徽标加 `data-testid="vision-badge-{name}"`，并把该用例改成按 testid 断言（**更精确，不是放水**）。

---

## 5. ⚠️ 测试脚手架的四个坑（下一轮继续做时同样适用）

上一轮 13 个用例**整片超时**，根因不在被测代码。按顺序记下：

| # | 坑 | 现象 |
|---|---|---|
| 1 | **必须传 `open: true`**（+ `onClose`） | 不传则配置根本不加载，状态全停在默认值；PUT 发出的是默认值，断言看着像"配置没生效" |
| 2 | **必须 mock `DeviceContext`**（`useIsMobile`） | 没有 provider 时 `useIsMobile()` **抛错** ⇒ 面板整个渲染不出来。表现为"等不到任何 testid"而**不是报错**，最难查 |
| 3 | 还要 mock `DeploymentModeContext` / `apiGetDebugToken` / `getDefaultBaseUrl` | 缺则打开即抛（`apiGetBuildInfo` 返回 `null` 即可） |
| 4 | **等待标志要选"配置依赖且恒在"的** | 三态按钮在配置加载前就渲染（默认 auto）⇒ 拿它当标志会跑在 `setLlms` 之前；而选择器在"审核关闭/动画关闭"时**按设计不渲染**，等它会超时。最终用 `visual-review-hint`（内容由 `reviewMode` 决定，恒在） |

> 教训：**"等不到元素"优先怀疑"组件根本没渲染"，而不是"状态没更新"。**
> `useIsMobile` 缺 provider 这类会静默吞掉整棵树的错误，靠 `screen.debug()` 也看不出来。

---

## 6. 本轮验证

| 项 | 结果 |
|---|---|
| SettingsPanel 全目录（串行） | **10 文件 / 100 用例 全绿 / exit 0**（新增 13） |
| orchestrator + planner-turn | **46 / 46 全绿** |
| smoke 全量 | **PASS 237.8s / exit 0** |
| `shared` / `backend` / `frontend` 编译 | 全部 exit 0 |

---

## 7. 下一轮执行清单

1. **抽 `buildVisualReviewHook` 成可复用模块** → 在 `background-batch.ts` / `unified-batch.ts` 注入（§3）
2. 补该注入的回归用例（断言报告文本真的进了 `result.report`）
3. 更新本文档 §1 状态、走完七步（隔离审查 + smoke + 显式跑新增用例 + 归档 `milestone-smoke-visual-review-S5.log`）
4. 若确认"工具形态"不再引入，把 §2 的结论回写到主设计 §18.7（避免后来者按旧文档补两层不存在的门）


> Phase: **S5** ｜ 日期：2026-10-05 ｜ 工作树：`D:\work_dir\kw_tmp_worktree`
> **状态：🟡 部分完成**。设置页 UI（S5.4/S5.5/S5.6）**已落地并有 13 个用例**；
> 三层门禁（S5.1~S5.3）与 S4 交接的批量注入（D1）**未做**。**尚未归档为通过。**

---

## 1. 范围与状态

| ID | 任务 | 状态 |
|---|---|---|
| **S5.1** | 层① 提示词门：`SkillRunEnv` 加 `visualReviewMode` | ⬜ 未做 |
| **S5.2** | 层② 主 Agent 工具门（`tools/context.ts` + 工具工厂内删工具） | ⬜ 未做 |
| **S5.3** | 层③ 子 agent 工具门 | ⬜ 未做 |
| **S5.4** | 设置页：三态开关 + 「视觉审核用哪个模型」选择器（D-5） | ✅ **完成**（13 用例） |
| **S5.5** | i18n 三语言 | ✅ **完成**（各 13 键） |
| **S5.6** | `review_animation_mode="off"` 置灰 + 解释（D-3） | ✅ **完成** |
| — | S4 交接 **D1**：批量路径组合根注入 | ⬜ 未做 |

---

## 2. S5.4 实现要点

- **三态开关** `data-testid="visual-review-mode-{off,auto,always}"`
  - 文案用 **`settings.visualReview_*`**（不检查/按需检查/每次检查），**不复用** `settings.off/auto/always`
  - `reviewMode === "off"` 时三档 `disabled` + 解释文案（S5.6 / 决策 D-3）
- **模型选择器** `data-testid="visual-review-llm-select"`
  - 候选 = `llms` 里 **`vision === true`** 的项（与后端能力门**同口径**；`undefined` = 未知，后端也会跳过）
  - 排序保证确定性；首项空值 = 「自动挑选」
  - 无候选 ⇒ `data-testid="visual-review-no-model"` **明示**，不给空下拉框
  - 视觉审核关闭 / 动画关闭时**不显示**选择器
- **`handleSetVisualReview(mode, llm)`**：**一次 PUT 带全部 6 个 content_gen 字段**
  （后端是全量替换，少传一个就重置成默认值 —— S0 审查抓到的静默重置 bug）

### 2.1 顺带修的一处可测性问题
LLM 列表行的 vision 徽标原先拼在行文本里，既有用例用 `getByText(/图片/)` **模糊匹配**——
面板里任何别处提到"图片"（例如本功能的说明文案）都会让它误命中多个元素。
已给徽标加 `data-testid="vision-badge-{name}"`，并把该用例改成按 testid 断言（**更精确，不是放水**）。

---

## 3. ⚠️ 测试脚手架的四个坑（下一轮做 S5.1~S5.3 时同样适用）

上一轮 13 个用例**整片超时**，根因不在被测代码。按顺序记下：

| # | 坑 | 现象 |
|---|---|---|
| 1 | **必须传 `open: true`**（+ `onClose`） | 不传则配置根本不加载，状态全停在默认值；PUT 发出的是默认值，断言看着像"配置没生效" |
| 2 | **必须 mock `DeviceContext`**（`useIsMobile`） | 没有 provider 时 `useIsMobile()` **抛错** ⇒ 面板整个渲染不出来。表现为"等不到任何 testid"而**不是报错**，最难查 |
| 3 | 还要 mock `DeploymentModeContext` / `apiGetDebugToken` / `getDefaultBaseUrl` | 缺则打开即抛（`apiGetBuildInfo` 返回 `null` 即可） |
| 4 | **等待标志要选"配置依赖且恒在"的** | 三态按钮在配置加载前就渲染（默认 auto）⇒ 拿它当标志会跑在 `setLlms` 之前；而选择器在"审核关闭/动画关闭"时**按设计不渲染**，等它会超时。最终用 `data-testid="visual-review-hint"`（内容由 `reviewMode` 决定，恒在） |

> 教训：**"等不到元素"优先怀疑"组件根本没渲染"，而不是"状态没更新"。**
> `useIsMobile` 缺 provider 这类会静默吞掉整棵树的错误，靠 `screen.debug()` 也看不出来。

---

## 4. 本轮验证

| 项 | 结果 |
|---|---|
| SettingsPanel 全目录（串行） | **10 文件 / 100 用例 全绿 / exit 0**（新增 13） |
| smoke 全量 | **PASS 234.3s / exit 0** |
| `frontend` 编译 | **✓ built 3.51s** |

---

## 5. 下一轮执行清单

1. **S5.1**：`skills/types.ts` 的 `SkillRunEnv` 加 `visualReviewMode`（**不要沿用 `intro_generation_mode`**，§17.8.3）
2. **S5.2**：`tools/context.ts` 加字段 + 工具工厂内删工具门（照 `html-tools.ts:737-740`）
3. **S5.3**：子 agent 工具门（照 `page-gen-spec.ts:203-205` / `animation-gen-spec.ts:163-165`）
4. **D1**：`planner-turn.ts` 构造 `OrchestrationToolContext` 时注入 `visualReview`（与路由的 `buildVisualReviewHook` 共用实现）
5. 走完七步：隔离审查 + smoke + 显式跑新增用例 + 归档 `milestone-smoke-visual-review-S5.log`

**S5 通过标准**（§18.7）：`off` 档 = 提示词无痕 + 工具不存在 + chromium 不启动（零 token 零时间）。
