# 2026-09-02 重复学习计划去重 — 正交场景设计（A方案）

## Context
线上 `s_20260901_085523_649_0001` 同一主题 `Git与AI Agent协同使用（够用即可，不深入原理）` 产生 2 个 Plan（`plan-mthyiaap` 0/7 probing 与 `plan-mthyw98b` 0/8 active）。现场：首轮 `decompose→create` 后 quiz 链接裸路径不可点，用户说“你出的题在哪里，给的路径也不是一个能打开的链接”，LLM 在 `t_1788224782198_jkdlfi` 又 `decompose {goal:"Git与AI…"}`（少 `学习` 前缀）→ `list`/`get` 已看到旧计划仍 `create` → 语义重复。

`LearningPlanService.createPlan` 去重为 `p.goal===goal` 严格相等 `services/learning-plan-service.ts:173`，无归一；`context.ts:608` 的 `plans_summary` 是全局列表软提示，未做 `session` 精准绑定，也无语义判同。

本设计按 **A方案**：不改存储，**归一 + 会话级语义检索**（`fastPath` 归一命中则 0 token，否则一次轻量 LLM 判同，复用 `guard.ts:234 checkRelevanceWithLLM` 模式）+ `probe` 返回 markdown 链接 + 提示词加“链接类诉求禁止重建”。

## 改动面
- `packages/backend/src/agents/tools/learning-tools.ts` 主改：`create_learning_plan` 前置语义检索、复用分支
- `packages/backend/src/services/learning-plan-service.ts` 导出 `normalizeGoal` 供复用
- `packages/backend/src/agents/context-prompts.ts` 一行文案加固
- `packages/shared` 无改动

## 正交维度（独立轴）

| 维度 | 取值 | 风险 |
|------|------|------|
| D1 goal 字符串形态 | exact same / 去`学习`前缀 / 去括号修饰语`（够用即可…）` / 全角半角括号混用 / 标点/空格差异 / 同义改写`Git和AI协作` | 高 — 直接决定 L1 是否命中 |
| D2 用户意图 | 新开学习`我想学X` / quiz链接修复`链接打不开` / 续学`继续学X` / 闲问`什么是X` / 无关闲聊 | 高 — 决定是否应进 `decompose/create` 分支 |
| D3 已有计划状态 | 无 / probing / active / paused / completed / abandoned | 高 — 仅 IN_PROGRESS 需去重 |
| D4 `guidedLearning` | on / off | 中 — off 时不注入 `plans_summary`，不走本逻辑 |
| D5 会话关系 | 同 session（上轮刚建） / 跨 session / 无 sessionId | 高 — 同 session 应优先命中 L2 的“本轮相关计划”检索 |
| D6 `decompose` 非确定性 | 二次 `concepts` 相同 / 不同（7 vs 8） | 中 — 不同会放大重复感知 |
| D7 是否走过 `list` | 已 `list` 并看到旧计划 / 未 `list` | 高 — 日志实锤已 `list` 仍重建 |

## 维度覆盖用例（按维度覆盖度自适应，不设固定数）

> 复现必选：覆盖 D1×D2×D3(probing)×D5同session×D7已list 的线上原案；其余维度各至少 1 例；高风险维度含边界/非法/幂等。

| 用例 | 维度组合 | 预期 | 类型 |
|------|----------|------|------|
| C1 **BUG复现-线上原案** | D1 去`学习`前缀 + D2 链接修复 + D3 probing + D5 同session + D7 已list | 第二轮 `create` 应被拦截复用旧 plan，`plans.length===1` 且 `toolCalls` 不含二次 `create`（当前必现 `plans===2` 即 BUG） | mock UNIT + real LLM END2END |
| C2 全同串幂等 | D1 exact same + D2 新开 + D3 active | 二次同串 `create` 复用 `reuse:true` | mock |
| C3 去括号修饰语 | D1 去`（够用即可…）` + D2 新开 + D3 probing | `Git与AI Agent协同使用（够用即可…）` vs `Git与AI Agent协同使用` 判同 → 复用 | mock + real |
| C4 全角半角 | D1 `（` vs `(` | 归一后同 → 复用 | mock |
| C5 同义改写 | D1 `Git和AI协作` vs `Git与AI Agent协同使用` + D2 新开 | L1 不命中，L2 LLM 判同 → 复用 | real LLM |
| C6 无关主题不误杀 | D1 完全不同主题`学勾股定理` vs 已有 `Git…` | 不判同 → 允许新建 `plans===2` | mock |
| C7 终态不拦截 | D3 completed/abandoned + D1 同串 | 终态不算 IN_PROGRESS → 允许新建 | mock |
| C8 闲问/链接修复不应进建计划 | D2 闲问`什么是Git` / D2 `链接打不开` 无新目标 | 不应调 `decompose/create`，应 `edit_html` 或直接返回 `quiz_link` | mock |
| C9 跨 session 同义仍应复用 | D5 跨 session + D1 去前缀 | 全局去重仍生效（非仅 session 绑定） | mock |
| C10 幂等：同参数二次调用 | D7 已list + 同 `goal` 调两次 `create_learning_plan` | 第二次 `id` 不变 | mock |
| C11 非法：空 goal | D1 空串 | `create` 报 `error 缺少必要参数：goal` | mock |
| C12 guidedLearning=off | D4 off | 不注入 `plans_summary`，但 L1/L2 仍在工具层生效（不依赖提示词） | mock |

## 验收
- C1 在修复前 **失败**（`plans===2`），修复后 **通过**（`plans===1` 且复用 `plan_id===旧`）。
- 全量 `node scripts/test.mjs smoke` 绿；`real:only-cached` 回放绿；`L2` 的 LLM 判同仅在 `fastPath` 未命中时触发，超时/解析失败降级为 `fastPath` 不抛错。

## 不做
- 不改 `ChatSession` 存储（B方案的 `related_plan_ids` 留后）。
- 不引 embedding 服务。
