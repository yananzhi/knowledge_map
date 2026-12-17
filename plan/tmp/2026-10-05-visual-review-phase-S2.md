# S2 正交场景设计 — critic：视觉评审

> Phase: **S2**（Phased Mode 第 2 阶段）
> 日期：2026-10-05
> 主设计文档：`plan/tmp/2026-10-05-截图视觉审核-实现设计方案.md`（§18.4 定义 S2 范围，§8 给出 critic 设计）
> 前置：**S0/S1 已完成**（`visual_review_mode` 配置就位；`capturePage` 能产出全套素材）
> 本阶段只做「拿素材 → 调视觉模型 → 出结构化 findings」。**不含修复与编排**（属 S3）。

---

## 0. S2 范围

| ID | 模块 | 职责 |
|---|---|---|
| S2.1 | `critic/prompt.ts` | critic system + user 提示词（**意图 + 代码 + 图片 + 文本锚点**） |
| S2.2 | `critic/run-critic.ts` | **独立 `generateText` 调用**（截图走 user message，不复用 `chatStream`） |
| S2.3 | `critic/parse-findings.ts` | findings JSON 容错解析 |
| S2.4 | `critic/critic-llm.ts` | **critic LLM 解析 + 能力门（fail-closed）+ 首败熔断**（D-5） |
| S2.5 | `critic/types.ts` | findings 契约 + 结果类型 |
| — | 配置 | 新增 `content_gen.visual_review_llm?: string`（+ lazy 迁移 + 规范文档登记） |

### 0.1 三条不可违反的地基（来自 S0/S1 审计）

1. **截图走 user message，不走 tool result**（§4 协议矩阵：4/4 vs 2/4，且不支持的两个是静默失败）
2. **critic 在独立上下文里跑，用完即弃**（§5.3 零污染；**绝不挂会话消息**）
3. **能力缺失 fail-closed**（§17.8.5；D-5：没配视觉模型就跳过 + 说明，绝不静默当"通过"）

---

## 1. 正交维度分析

### D1 critic LLM 解析与能力门（S2.4）—— 决策 D-5 的落地

| 取值 | 期望 |
|---|---|
| `visual_review_llm` 显式指定 + 该 LLM `vision === true` | ✅ 用它 |
| `visual_review_llm` 显式指定但 `vision !== true` | ⛔ **跳过 + 说明"该模型未声明支持图片"**（fail-closed） |
| `visual_review_llm` 指定了一个**不存在**的名字 | ⛔ 跳过 + 说明（配置指向不存在项） |
| 未指定 + 存在唯一 `vision === true` 的 LLM | ✅ 自动选它 |
| 未指定 + 存在**多个** `vision === true` | ✅ 选稳定的一个（按名字排序取首个 —— **必须确定性**，不能依赖对象键序） |
| 未指定 + **没有任何** `vision === true` | ⛔ 跳过 + 说明"请去设置里勾选支持图片的模型" |
| `vision === undefined`（老配置） | ⛔ **跳过**（fail-closed；`absent` 与 `false` 同等对待） |
| 指定项的 `api_key` 为空 | ⛔ 跳过 + 说明（没配 key） |

**高危**：`vision === undefined` 若按"放行"处理，会在**每一份老配置**上尝试视觉调用 → 反复失败（正是 DSH 原则 2 警告的误放）。

### D2 首败熔断（S2.4）

| 取值 | 期望 |
|---|---|
| 首次因"模型不支持图片/modality"失败 | ✅ 记录熔断 → **本进程内**同 `(provider, model)` 不再尝试 |
| 熔断后再次调用 | ⛔ 立即返回"已熔断"，**不发请求** |
| **不同** `(provider, model)` | ✅ 互不影响（A 熔断不牵连 B） |
| 非能力类错误（网络/超时/5xx） | ✅ **不熔断**（那是瞬时故障，不是能力缺失） |
| 重置（测试隔离） | ✅ 提供 `resetCriticBreaker()` |

**高危**：把所有错误都当"能力缺失"熔断 → 一次网络抖动就让功能永久失效。

### D3 输入构成（S2.1）

| 取值 | 期望 |
|---|---|
| 容器带 `data-viz-intent` | 意图进入 prompt，作为**验收判据** |
| 容器**不带**该属性（当前所有真实页面） | 不带意图，但仍要审；prompt 不得因此崩 |
| 容器带代码 | 代码进入 prompt，**带体积标注** |
| 代码缺失（`code === null`） | 跳过代码段，不崩 |
| 静态帧 1 张 / 多张 | 拼图后作为 1 张图 |
| 交互步 N 张 | 另一张拼图，**标注 `step n/N: <按钮名>`** |
| 整页 | 作为第 1 张图 |
| **图文顺序** | **文本锚点必须先于对应图片**（DSH 原则 1，§2.2） |
| iframe 型容器（S1 的 `hasVizIframe`） | prompt 里**显式声明**"iframe 内部未做帧级审核"，不得当作"已审无问题" |
| 容器采集失败（S1 的 `failed`） | **不得**进入 prompt 当作"审过了" |
| 容器被跳过（`skip`） | 同上 |

**高危**：S1 引入的 `failed`/`skip` 两个位如果在这一层被忽略，S1 的修复就白做了 —— 下游会把"没采到"读成"没问题"。

### D4 LLM 调用与容错（S2.2）

| 取值 | 期望 |
|---|---|
| 正常返回 JSON | ✅ 解析成功 |
| 带 ```json 围栏 | ✅ 剥离围栏后解析 |
| 前后有废话 | ✅ 提取首个 JSON 对象 |
| JSON 截断（推理模型 token 耗尽） | ✅ 明确失败（`verdict: "error"`），**不抛** |
| 返回**非 JSON** 纯文本 | ✅ `verdict: "error"` + 保留原文进 `rawText` |
| 调用抛错（网络/400/超时） | ✅ 返回 `{ok:false, reason}`，**不抛**给调用方 |
| `signal` 已 aborted | ✅ 抛 `AbortError`（取消必须传播） |
| `maxOutputTokens` | ✅ **≥4096**（项目规范：推理模型下限；否则思考阶段吃光预算 → 空响应） |

### D5 findings 契约（S2.5）

| 取值 | 期望 |
|---|---|
| `verdict: "pass"` + 空 findings | ✅ 一致 |
| `verdict: "issues"` + 有 findings | ✅ 一致 |
| `verdict: "issues"` + **空** findings（自相矛盾） | ✅ 容错：降级为 `pass` 并记 note（不能凭空造问题） |
| `verdict: "pass"` + **有** findings（自相矛盾） | ✅ 容错：降级为 `issues`（有具体问题就以问题为准） |
| `severity` / `kind` 非法值 | ✅ 回落合法默认，不丢整条 |
| finding 缺必填字段 | ✅ 丢弃该条 + 记 note，其余保留 |
| findings 不是数组 | ✅ 视为空 + note |
| 额外未知字段 | ✅ 忽略（不报错） |

### D6 成本上限（S2.5）

| 取值 | 期望 |
|---|---|
| 图片总数超上限（默认 8） | ✅ 截断并在 prompt/report 里**显式说明"另有 N 张未送"**（不静默丢弃） |
| 代码体积 | ✅ 在 prompt 里标注字符数/token 估算，供模型与排查参考 |
| findings 条数上限 | ✅ 截断 + 说明 |

---

## 2. 维度汇总

| 维度组 | 正交维度数 | 用例数 |
|---|---|---|
| D1 critic LLM 解析与能力门 | 8 | 10 |
| D2 首败熔断 | 5 | 6 |
| D3 输入构成 | 11 | 12 |
| D4 调用与容错 | 8 | 10 |
| D5 findings 契约 | 8 | 9 |
| D6 成本上限 | 3 | 4 |
| **合计** | **43** | **51** |

> 数量是参考不是门槛。硬门 = 每个正交维度 ≥1 用例 + 6 类高危各 ≥1 边界/非法输入。

### 2.1 高危类别覆盖检查

| 高危类别 | 对应 |
|---|---|
| 状态转换（合法+非法） | D1 八种配置形态；D5 自相矛盾的 verdict/findings 组合 |
| 异常/错误路径 | D4 截断/非 JSON/调用抛错；D2 非能力类错误不熔断 |
| 时序/顺序竞态 | D2 熔断的进程内状态；D4 abort 传播 |
| 空/null/初始态 | D3 无意图/无代码/单帧；D5 findings 非数组 |
| 幂等 | D2 重复熔断；D4 重复解析同一文本 |
| 边界输入 | D6 上限截断；D1 名字不存在/多个候选 |

**6/6 覆盖** ✅

---

## 3. 测试策略（**S2 的关键设计**）

**critic 的核心是"调 LLM"，但测试不能真调 LLM。** 做法：

- **把"文本 → findings"的解析做成纯函数**（`parseFindings(rawText)`）→ 绝大多数契约用例零依赖、极快
- **把"素材 → prompt 字符串"做成纯函数**（`buildCriticUserText(input)`）→ 输入构成的用例零依赖
- **把"配置 → critic LLM"做成纯函数**（`resolveCriticLlm(userConfig)`）→ 能力门用例零依赖
- 只有 `runCritic` 需要 `model` 参数：**接受注入的 `LanguageModelV3`**（与项目既有模式一致 —— `review-animation-agent` 等都由调用方先 `createModel()` 再传入）。测试注入 mock model。

→ 这样 S2 的**全部 51 个用例都可以在无网络、无真实模型下跑**，且快。

真实 LLM 验证属 **S7**（那条"故意埋视觉错误"的用例）。

---

## 4. 不做的事（S2 边界）

- ❌ 不做修复（S3）
- ❌ 不接线到 agent-flow / orchestrator（S4）
- ❌ 不做设置页 UI（S5）—— 本阶段只加 `visual_review_llm` 配置字段与 lazy 迁移
- ❌ 不改提示词变体（S6）
- ❌ 不做真实 LLM 端到端（S7）
