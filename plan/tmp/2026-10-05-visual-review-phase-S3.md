# S3 正交场景设计 — pipeline：编排 + 修复 + 复验

> Phase: **S3**（Phased Mode 第 3 阶段）
> 日期：2026-10-05
> 主设计文档 §18.5 定义 S3 范围；§17.8.7 定义降级语义；§17.5 E-6 定义 `_visual_review.json` 的教训
> 前置：**S0/S1/S2 已完成**（配置就位；`capturePage` 能产素材；`runCritic` 能出 findings）
> 本阶段只做**编排**。**不接线到 agent-flow / orchestrator**（属 S4）。

---

## 0. S3 范围

| ID | 模块 | 职责 |
|---|---|---|
| S3.1 | `pipeline/run-visual-review.ts` | `capture → critic → fix → verify` 编排 + 三层门禁 |
| S3.2 | `pipeline/findings-to-problem.ts` | findings → 修复用 `problem` 文本（**纯函数**） |
| S3.3 | 复验循环（在 S3.1 内） | K=1（`auto`）/ K=2（`always`），有硬上限 |
| S3.4 | `pipeline/types.ts` | 结果类型：**三态显式区分**（见 D4） |
| S3.5 | `pipeline/store.ts` | `_visual_review.json` 生命周期：写 / **读** / 失效 / 清理 |

---

## 1. 三条地基（来自 S0/S1/S2 的既有结论）

1. **不标 failed**（§17.8.7）：截图/LLM/修复基础设施失败 ⇒ 页面既然生成成功就**绝不标 failed**。
   标 failed 的代价是三重：进用户可见失败清单、消耗 `retry_task` 预算、
   若根因是"模型没视觉"会让 planner **无限重试**。
2. **`_visual_review.json` 必须有 reader**（§17.5 E-6）：`_validation.json` 的反面教材是
   "只写不读 + 不在 `DEFAULT_WORKSPACE_IGNORES` 里 ⇒ 被测试当污染信号"。
3. **顺序：self_check 通过才跑视觉**（§5.1）：视觉审核是"最后一公里"，
   页面本身有结构错误时应先修结构，不该让 critic 去评一张必然有问题的图。

---

## 2. 正交维度分析

### D1 三层门禁（S3.1）

| 取值 | 期望 |
|---|---|
| `visual_review_mode === "off"` | ⛔ 直接返回 `skipped(reason=off)`，**绝不启 chromium** |
| 已取消（signal aborted） | ⛔ 立即抛 `AbortError`，不启 chromium |
| `self_check` 未通过 | ⛔ `skipped(reason=self-check-failed)`，不启 chromium |
| `self_check` 未运行 / 状态未知 | ⛔ `skipped(reason=self-check-unknown)`（**fail-closed**：拿不到"结构没问题"的证据就不跑） |
| `self_check` 通过 + mode=`auto` | ✅ 跑，K=1 |
| `self_check` 通过 + mode=`always` | ✅ 跑，K=2 |
| 浏览器不可用 | ⛔ `degraded(reason=browser-unavailable)`，**不抛** |
| critic LLM 不可用（能力门/熔断） | ⛔ `degraded(reason=<能力门原因>)`，不启 chromium（**先查能力门再截图**，避免白截图） |

**高危**：能力门放在截图**之后** ⇒ 每次都要白启一次浏览器才发现没模型。

### D2 capture 与 critic 的失败语义（S3.4）

| 取值 | 期望 |
|---|---|
| 页面文件不存在 | `degraded(reason=capture-failed)` —— 页面本身可能是别的问题，但**本函数不标 failed** |
| 整页截图失败（重试后仍失败） | S1 已降级为视口截图 + warning ⇒ 继续跑 |
| 单容器采集失败 | S1 已标 `failed` 位 ⇒ 进 prompt 说明"未审核"，继续跑 |
| critic 返回 `verdict:"error"`（解析失败） | `degraded(reason=critic-unparsable)`，**不算审核通过** |
| critic 调用抛错（网络/瞬时） | `degraded(reason=critic-call-failed)` |
| **以上任一情况** | ✅ 结果 `outcome !== "failed"`；**没有任何路径返回"页面失败"** |

### D3 findings → 修复（S3.2）

| 取值 | 期望 |
|---|---|
| `verdict:"pass"`（无 findings） | ⛔ **不调修复** |
| 只有 `low` 严重度 | ⛔ 不调修复（只报告）——低危不值得动页面，且每次修复都是一次全页重写风险 |
| 有 `high` 或 `medium` | ✅ 调修复，problem 文本含这些 findings |
| 修复函数返回失败 | `degraded(reason=fix-failed)`，**保留 findings 供报告** |
| 修复函数抛错 | 同上，**不抛给调用方** |

### D4 复验循环（S3.3）

| 取值 | 期望 |
|---|---|
| K=1，修复后复验通过 | 结束，`outcome="fixed"` |
| K=1，修复后复验仍有 findings | 结束（**不续修**），`outcome="issues-remain"` + 保留两轮 findings |
| K=2，第 1 轮复验仍有问题 | 再修 1 次 → 第 2 轮复验 → 结束 |
| 复验自身失败（截图/LLM） | 立即结束并 `degraded`，**不重试**（避免"复验失败→以为没修好→再修"的放大） |
| 硬上限 | 无论 mode 如何，修复调用**最多 K 次**、复验**最多 K 次**（防未来改坏） |

### D5 `_visual_review.json` 生命周期（S3.5）

| 取值 | 期望 |
|---|---|
| 审核完成（含 pass / issues） | ✅ 写入 `nodes/{nodeId}/_visual_review.json` |
| 跳过（off / self-check 未过） | ✅ 写入（`status:"skipped"`）——**记录"为什么没审"**同样重要，否则用户看到"没审"无从判断 |
| 降级（采集/critic 失败） | ✅ 写入（`status:"degraded"` + reason） |
| 节点页面重新生成 | 覆盖旧文件（`updatedAt` 更新） |
| **读取** | ✅ 必须有 reader：`readVisualReviewReport()` + debug API |
| 测试期望 | ✅ 加入 `DEFAULT_WORKSPACE_IGNORES`（运行时产物，与 `traces/**` 同类） |
| 原子写 | ✅ 先写 tmp 再 rename（照 `config-service.writeConfig`）——审核与页面生成可能并发 |
| 损坏文件 | 读取时返回 null + logWarn，**不抛** |

### D6 findings → problem 文本（S3.2 纯函数）

| 取值 | 期望 |
|---|---|
| 多条 findings | 全部列出，按 severity 降序（high 在前，修的人先看要紧的） |
| 含 target / intentClause | 带上，让修复者知道改哪个容器、违背了哪条意图 |
| 含 frameIndex | 带上（"第 3 帧"） |
| 文本超长 | 截断 + 说明（防把整个 findings 塞爆修复 prompt） |
| 空 findings | 返回空串（调用方据此不调修复） |
| 文本含换行/结构标记 | 清洗（照 S2 的 `sanitizeUntrustedText` 思路） |

---

## 3. 维度汇总

| 维度组 | 正交维度数 | 用例数 |
|---|---|---|
| D1 三层门禁 | 8 | 10 |
| D2 失败语义 | 6 | 7 |
| D3 findings → 修复 | 5 | 6 |
| D4 复验循环 | 5 | 6 |
| D5 报告生命周期 | 8 | 10 |
| D6 problem 文本 | 6 | 7 |
| **合计** | **38** | **46** |

### 3.1 高危类别覆盖检查

| 高危类别 | 对应 |
|---|---|
| 状态转换（合法+非法） | D1 八种门禁形态；D4 循环终止 |
| 异常/错误路径 | D2 全部失败路径；D3 修复抛错；D5 损坏文件 |
| 时序/顺序竞态 | D5 原子写；D1 取消传播 |
| 空/null/初始态 | D3 空 findings；D5 不存在的报告；D6 空输入 |
| 幂等 | D5 重复写覆盖；D4 达到上限即停 |
| 边界输入 | D4 K 上限；D6 超长文本 |

**6/6 覆盖** ✅

---

## 4. 测试策略

**全部依赖注入，零真实浏览器、零真实 LLM**：

```ts
interface VisualReviewDeps {
  capturePage: (opts) => Promise<PageCaptureResult>;   // 注入：测试给假素材
  runCritic: (input) => Promise<RunCriticOutcome>;      // 注入：测试给假 findings
  runFix: (problem: string) => Promise<FixOutcome>;     // 注入：测试计数
  resolveCritic: () => CriticLlmResolution;             // 注入：测试控制能力门
  encodeForModel / buildFilmstrip: ...                  // 注入：测试可跳过真拼图
  now: () => number;                                    // 注入：确定性时间
}
```

→ 这样 D1~D6 的 46 个用例**全部**可在无网络、无浏览器下跑，且极快。
真实浏览器/LLM 的组合验证属 **S7**。

---

## 5. 不做的事（S3 边界）

- ❌ 不接线到 `agent-flow.ts` / `orchestrator.ts`（S4）
- ❌ 不做页面类型分流（`page:quiz` 只报告等，S4.4）
- ❌ 不做设置页 UI（S5）
- ❌ 不改提示词（S6）
- ❌ 不做真实端到端（S7）

---

## 6. ⚠️ 传递给 S4 的验收项（S3 审查发现，**必须逐条核对**）

> 这些是 S3 审查确认"当前不成立、但计划内由后续阶段补上"的点。
> **不核对就会变成"单测全绿但功能不可用"。**

| # | 项 | 要求 |
|---|---|---|
| **C1** | **生产接线** | `runVisualReview` / `writeVisualReviewReport` 目前**调用点全在测试里**。S4 接线后必须验证：`visual_review_mode="always"` 的真机路径上，`nodes/{id}/_visual_review.json` **真的出现** |
| **C2** | **`store.ts` 的过时注释** | 该文件头写着"谁读 … + debug API"，但**当前没有这个 debug API**。S4 要么补上 reader 端点，要么把注释改成将来的措辞。**别让注释说谎** |
| **C3** | **chromium 并发上限** | 单节点最多 ~5 次 chromium 启动且**无并发限制**。S4 按决策 D1 上 `Semaphore(2)` 时，必须覆盖到**整个 pipeline**（而不只是截图那一段） |
| **C4** | **E-6 端到端** | "`_visual_review.json` 必须有 reader"目前**只由单测自证**（测试自己 import 了 reader）。S4 需要一个真实的消费方（debug API 或报告文本） |

