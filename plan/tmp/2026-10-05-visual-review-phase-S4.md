# S4 正交场景设计 — 接线：主 Agent + 批量

> Phase: **S4**（Phased Mode 第 4 阶段）
> 前置：S0/S1/S2/S3 已完成（377 个 visual-review 用例全绿）
> 主设计文档 §18.6 定义 S4 范围；§17.8.1/2/3/8/9 定义五处已知冲突
> **本阶段唯一目的：让前面四阶段的成果在真实路径上真的跑起来。**

---

## 0. ⚠️ 先修一个 S3 暴露的设计缺陷（否则接线也白接）

S3 的 `SelfCheckState = "passed" | "failed" | "unknown"`，且 `unknown` → **跳过**（fail-closed）。

**问题**：**主 Agent 路径根本没有 self-check**（那套 `self_check_mode` 是 page-gen 子代理的）。
若主 Agent 传 `unknown`，视觉审核在**默认配置下永远不会跑**——功能名存实亡。

**修法**：区分「有自检但结果未知」与「这条路径没有自检」：

| 取值 | 含义 | 行为 |
|---|---|---|
| `passed` | 自检跑过且通过 | ✅ 跑 |
| `failed` | 自检跑过且未通过 | ⛔ 跳过（先修结构） |
| `unknown` | **有**自检，但拿不到结果 | ⛔ 跳过（fail-closed，避免评一张必然有结构问题的图） |
| `not-applicable` | **这条路径没有自检**（主 Agent） | ✅ 跑（视觉审核就是最后一道检查） |

---

## 1. S4 范围

| ID | 任务 | 关键点 |
|---|---|---|
| **S4.1** | 主 Agent 后置钩子 | ⚠️ **门只读 `visual_review_mode`，去掉 `introGenerationMode === "single-file"`**——照抄既有门会让功能在默认 `simple` 下静默失效 |
| **S4.2** | 批量挂载点 | 子任务完成、`writeBatch` 之后 |
| **S4.3** | 并发 `Semaphore(2)`（决策 D1） | **限截图**；LLM 本就串行（`guard-config.max_parallel_llm_calls = 1`） |
| **S4.4** | 页面类型分流 | `page:quiz`/`page:exercise` → **只报告不自动修**；`page:wrongbook` → **跳过**；纯文字页 → **仍截图**审版面 |
| **S4.5** | `review_animation_mode === "off"` → 视觉也停（D-3） | 钩子入口一个 if |
| **S4.6** | 生成路径上下文透传 | 让 critic 知道页面出自哪条路径（§17.8.9 三方说法矛盾） |

---

## 2. 正交维度分析

### D1 钩子决策（S4.1/S4.4/S4.5）——**纯函数**

| 取值 | 期望 |
|---|---|
| `visual_review_mode = "off"` | ⛔ skip(`mode-off`)，**不启浏览器** |
| `review_animation_mode = "off"` | ⛔ skip(`animation-review-off`)，**不启浏览器**（决策 D-3） |
| `node_type = "page:wrongbook"` | ⛔ skip(`wrongbook-skip`)：系统托管，禁 LLM 生成 |
| `node_type = "page:quiz"` / `"page:exercise"` | ✅ **跑，但 `allowAutoFix = false`**（只报告不自动改；视觉 LLM "修版面"有诱导重写脚本的风险） |
| `node_type = "page:intro"` / `"page:reference"` / `"knowledge"` | ✅ 跑 + 允许修复 |
| 纯文字页（无 `.animation-container`） | ✅ **仍截图**审版面——**不得**用"有没有容器"决定是否截图（§17.8.8：零容器是既存合法态） |
| `selfCheck = "failed"` / `"unknown"` | ⛔ skip |
| `selfCheck = "passed"` / `"not-applicable"` | ✅ 跑 |
| `visual_review_llm` 未配置且无 vision 模型 | ⛔ skip(`critic-unavailable`)——由 S2 能力门保证，此处不重复判断 |

**高危**：把"有没有 `.animation-container`"当截图开关 ⇒ 纯文字页永远不被审（而那正是截图强项）。

### D2 并发（S4.3）

| 取值 | 期望 |
|---|---|
| 多个节点同时审核 | ✅ 同时在跑的 pipeline ≤ 2（`Semaphore(2)`） |
| 单个节点 | ✅ 不额外占用 |
| 排队期间取消 | ✅ 排队中被取消时**不进 pipeline** |

### D3 结果消费（S4.1）

| 取值 | 期望 |
|---|---|
| `pass` | ✅ 不打扰用户（**不产生 SSE**） |
| `fixed` | ✅ 报告文本写入（交代修了什么） |
| `issues-remain` | ✅ 报告文本 + `html_validation_warning` 类通知 |
| `skipped` / `degraded` | ✅ **不标页面失败**；记 `agentLog` + 写报告文件；`degraded` 给降级通知 |
| 报告文件写失败 | ✅ 不影响主流程（只 logWarn） |

### D4 报告文本（S4.6）

| 取值 | 期望 |
|---|---|
| 含 findings | 列出（按严重度） |
| 含 fixedFindings | 区分"已修"与"残留" |
| 跳过/降级 | 说明**为什么没审**（用户能据此自救） |
| 无问题 | 一句话结论 |

---

## 3. 维度汇总

| 维度组 | 正交维度数 | 用例数 |
|---|---|---|
| D1 钩子决策 | 9 | 11 |
| D2 并发 | 3 | 4 |
| D3 结果消费 | 5 | 7 |
| D4 报告文本 | 4 | 5 |
| **合计** | **21** | **27** |

**6 类高危覆盖**：边界（D1 九取值）／异常路径（D3 写失败、D1 各 skip）／类型安全（判别联合）／
状态转换（三态消费）／并发时序（D2 信号量 + 取消）／与既有代码一致（`node_type` 常量、`Semaphore`）→ **6/6** ✅

---

## 4. 测试策略

- **决策与报告文本是纯函数** ⇒ 零依赖
- **runner 依赖注入**（照 S3）⇒ 零浏览器
- **接线点**（`agent-flow.ts` / `orchestrator.ts`）**只做最小改动**，靠既有 smoke 回归 + 新增的"门只读 visual_review_mode"断言保护

---

## 5. ⚠️ S3 传递来的 4 项必核验收项（不核对就会"单测全绿但功能不可用"）

| # | 项 | S4 要求 |
|---|---|---|
| **C1** | 生产接线 | `visual_review_mode="always"` 的真机路径上，`nodes/{id}/_visual_review.json` **真的出现** |
| **C2** | 过时注释 | `store.ts` 头注释称"谁读 … + debug API"，该 API **不存在** → 要么补，要么改注释 |
| **C3** | chromium 并发 | 单节点最多 ~5 次 chromium 启动且无限制 → `Semaphore(2)` 必须覆盖**整个 pipeline** |
| **C4** | E-6 端到端 | "必须有 reader"目前只由单测自证 → 需要真实消费方 |

---

## 6. 不做的事（S4 边界）

- ❌ 不做提示词三层门禁（S5.1~S5.3）
- ❌ 不做设置页 UI（S5.4）
- ❌ 不做意图声明提示词（S6）
- ❌ 不做真实 LLM 端到端（S7）
