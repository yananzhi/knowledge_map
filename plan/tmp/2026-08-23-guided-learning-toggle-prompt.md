# 引导式系统学习开关 — 开发任务提示词（Task Prompt）

> 用途：用于指导正常开发实现的任务提示词，可直接作为实现该功能的 Agent 指令。  
> 任务规模：**小任务（约 1 天）** — 配置开关 + 条件 prompt 注入。  
> 生成日期：2026-08-23  
> 关联 commit（原流程基线）：`f9efc5e`（`e6004f2^`，09 增量 1 之前的最后一个 docs-only 节点）及其 `packages/backend/src/agents/context-prompts.ts:13`；慢流程基线：`c1698a0`（学习请求处理准则六步决策树）

---

## 一、任务概述

本提示词即为开发任务的完整需求说明，配合本仓库上下文（`CLAUDE.md` + 附件文件列表）投喂给实现 Agent 即可开工。验收以 `## 验收标准` 为准。

---

## 一-附、执行约束 — `dev-with-tdd-review` Skill 全文内联（强制七步法，不可只引用）

> 本节为 Skill 母本 + 项目定制层的**全文搬运**（已将 `PROJECT_OVERRIDE` 占位替换为本项目实际取值），实现 Agent **必须**按此执行，不得跳步、不得只读引用。

### Core principle: coverage over count + 本任务额外硬门槛

- Skill 原原则：用例数与怀疑点数按任务难度自适应，**维度覆盖**是唯一硬门槛（trivial 6–10 / medium 15–40 / complex 60+ 仅为心理参考，禁止为凑数而 padding，也禁止因维度未覆盖而早停）。
- **本任务额外要求（覆盖 Skill 原 soft reference）**：无论难度如何，**测试用例总数必须 >20（即 ≥21）**，不满足则视为未通过。维度覆盖仍为硬门槛，两者**同时满足**才算 Step 3 达标。本任务虽为小任务（约 6 文件、无 SSE 并发），也必须通过拆分子路径（正常/边界/非法/空初始/幂等/三语言/双布局等）补足到 21+，而非复制同一逻辑路径。

### PROJECT_OVERRIDE（本项目实际取值，已代入下文各 Step）

| 占位 | 取值 |
|---|---|
| 基线 / smoke 命令 | `node scripts/test.mjs smoke` |
| 全量（smoke + real LLM mixed-cache） | `node scripts/test.mjs all` |
| 发版验证（Windows，~8-10min） | `node scripts/test.mjs release` |
| 单套件示例 | `node scripts/test.mjs backend` / `frontend` / `e2e` |
| 规划目录 | `plan/tmp/` |
| 正交设计文件名 | `{YYYY-MM-DD}-{topic-kebab-case}.md`（如 `2026-08-23-guided-learning-toggle.md`） |
| 构建顺序（关键，monorepo） | `npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend && npm run build -w @knowledge-world/frontend` — shared 必须先编译 |

### The seven steps（严格按序执行，不可跳步乱序）

#### Step 1 — Run baseline

```bash
node scripts/test.mjs smoke
```

记录基线结果（pass/fail、duration）；flaky 用例标注证据如“ran 5 times, 4 passed 1 failed”，flaky 豁免但需记录。

#### Step 2 — Orthogonal scenario design

在 `plan/tmp/` 写正交设计文档 `{YYYY-MM-DD}-{topic-kebab-case}.md`（本任务建议 `2026-08-23-guided-learning-toggle.md`），列出所有正交维度（如开关开启/关闭 × 新旧 config 缺字段 × 全量替换防重置 × 三语言 × 双布局）及组合，确保无独立行为路径遗漏。

#### Step 3 — Pick test cases by dimension coverage（本任务 ≥21 用例）

**Hard gates：**
1. 每个独立维度 ≥1 用例
2. 高风险维度各 ≥1 边界/非法输入用例（state transitions / exception / timing / empty/null/initial / idempotency / boundary inputs）
3. **本任务额外：用例总数 ≥21**

#### Step 4 — Implement code

按正交设计实现，遵循 ESM only / 禁 `any` / 强类型 / 跨平台 `path.join()` / 双模式不可互伤 / 前端双布局 `useIsMobile()` / 日志 `req.log`/`logWarn` 等约定。

#### Step 5 — Isolated sub-agent code review + TDD confirmation（核心）

smoke 之前起隔离子 agent 审查本次改动，6 类高风险各 ≥1 怀疑点（边界/异常/类型/状态/并发/与既有不一致），每点独立 TDD（写“疑似 bug 存在”用例→跑→ FAIL 则 fix、PASS 则翻转断言为回归），产出计入 smoke 范围。输出怀疑清单 + 逐点结论。

#### Step 6 — Verify

```bash
node scripts/test.mjs smoke
```

必须全绿（含 Step 5 产出的用例），不绿不进入 Step 7。

#### Step 7 — Archive evidence

存为 `plan/tmp/milestone-smoke-{N}.log`，含执行时间、各套件 pass/fail、子 agent 怀疑点数与逐点结论、flaky 标注。

#### Extra phases（按需追加）

- e2e：`node scripts/test.mjs e2e`
- Packaging：仅改 `build-bundle.ts`/`electron-builder.yml` 等时
- Real-LLM：`npm run test:real:only-cached` / `test:real:record`
- Agent 行为变更：需新增 `src/test-real/` 真实 LLM 用例

#### Build order reminder

改了 `shared` 源码必重跑 `npm run build -w @knowledge-world/shared`。

---

## 二、任务提示词正文（可直接复制）

### 背景

最近数个 commit（`e6004f2` probe 证据底座 → `b35d228` decompose 范围判定 → `1f05842` LearningPlanService → `30209b4` 七工具装配 → `c1698a0` 学习请求处理准则 + `plans_summary` 注入 → `1a7ed35` 学习计划面板）为“用户想学 X”链路增加了**引导式系统学习**能力：`decompose_learning_goal` 判定 `goal_scope`、结合 `Profile` 画像做前置诊断 `probe_concept_mastery`（≤6 题）→ `assess_probe_answers` 批量判定回写画像 → `create_learning_plan(probing)` → `advance_learning_plan(start)`。该链路个性化程度高，但**多轮 LLM 调用 + 问卷往返导致明显变慢**，不适合只想快速建节点/看页面的用户。

### 目标（用户请求）

在 **设置（Settings）** 中新增一个 **Checkbox**：

- **名称**：`引导式系统学习`（i18n key 如 `settings.guidedLearning`）
- **提示词/副标题**（hint，小字 11px #999）：`结合个性化画像与前置知识诊断来生成页面，速度较慢`（或英文 `Generates pages with personalized profile & prerequisite checks — slower`；i18n 三语言齐全）
- **语义**：
  - **勾选（true）** → 走**慢流程（引导式）**：启用 `c1698a0` 的「学习请求处理准则」六步决策树 + `plans_summary` 上下文 + 相关工具集（`decompose/probe/assess/create_plan/advance` 等），LLM 对“我要学 X”会做 `decompose → probe → assess → create_plan → advance` 的完整引导
  - **未勾选（false，默认）** → 走**原流程（快速）**：不注入该准则且**不注入相关工具集**，LLM 回到 `f9efc5e` 时代的快速路径——对“我要学 X”直接 `create_node`（+ 可选 `html`）生成介绍/练习页，不做 `decompose`/`probe` 分流

> 关键：开关应**全量控制所有相关影响**——关闭时，准则、上下文、工具集等所有引导式相关注入均不生效，不得残留。

### 原流程是什么（Commit 证据）

**原流程基线 commit**：`f9efc5e`（`e6004f2^`）的 `packages/backend/src/agents/context-prompts.ts:13`

```ts
export const BASE_SYSTEM_PROMPT = `你是一个面向小学生的AI学习伙伴...4. 如果学生说要学习某个知识点，引导他们了解该知识的基础内容

## 工具使用规范
### create_node — 创建知识节点
当用户说"添加XX"、"我要学XX"...时使用...
```

**无** `## 学习请求处理准则` 区块，`buildAgentContext` 当时仅注入 `selected_node / map_summary / recent_actions`（`profile_summary` 亦在 `295e764` 后才逐步深入，但与学习计划六步无关）。用户说“我要学分数”，LLM 直接 `create_node(node_id="math-fraction", ...)`，下一轮即可 `create_node(... html...)` 出页，无 `decompose`/`probe` 往返。

**慢流程基线 commit**：`c1698a0` 的 `context-prompts.ts:16` 新增：

```
## 学习请求处理准则（学习意图入口）
1. 判断意图：闲问答→直接回答；续学→ list_learning_plans ...
2. 判断范围：调 decompose_learning_goal，too_broad→引导细化2轮；suitable→create_learning_plan(probing)
3. 前置诊断：probe_concept_mastery（查画像，≤6题）
4. 判定：assess_probe_answers
5. 前置保障：缺口→ advance_learning_plan(start) ...
6. 缺口>3且全未学→建议换方向
```

并在 `context.ts:52` 注入 `plans_summary`。

**本开关的职责**：让运行时在上述两份 `BASE_SYSTEM_PROMPT` 之间**条件切换**（或对 `c1698a0` 区块做条件包含）。

### 约束

**功能约束：**

- 在 Settings 新增一个 Checkbox：`引导式系统学习`（`settings.guidedLearning`），hint 文案 `结合个性化画像与前置知识诊断来生成页面，速度较慢`（三语言），`data-testid` 可测，桌面/移动均可用。
- 配置项为 `content_gen.guided_learning: boolean`，`default(false)`，默认 false，老 `config.json` 缺字段时自动回填 `false`（行为保持不变）。
- 语义：`true` 走慢流程（引导式，启用准则 + 上下文 + 工具集），`false` 走原快速流程（`f9efc5e` 时代直接 `create_node`），**开关关闭时所有引导式相关注入（准则/上下文/工具）均不生效**。

**代码质量核心约束（必审）：**

- **禁止生硬写成两套流程**（如 `if (guided) { wholeFlowA } else { wholeFlowB }` 复制整段逻辑）。必须**找出两流程的区分点**，仅在区分点做条件分支，公共链路保持复用。区分点包括但不限于：系统提示词的“学习请求处理准则”区块、`plans_summary` 上下文注入、相关工具集的注册/可用性；开关关闭时上述区分点均不注入，其余公共部分不分支。

**技术约束：**

- ESM only、禁 `any`、强类型、`path.join()`、双模式不可互伤（`shared`/`context` 改动同时影响 desktop/server）、前端双布局 `useIsMobile()`、日志 `req.log`/`logWarn`、LF 行尾。
- `content_gen` 为全量替换语义，调用更新接口时必须补传全量字段，否则会被 zod default 重置（已踩坑）。

### 验收标准（Must）

**功能验收：**

1. **默认行为不变**：全新/旧 `config.json` 缺 `guided_learning` 时，`loadConfig` 读为 `false`，LLM 对“我要学分数”走原快速路径（`create_node` 直连，不出现 `decompose_learning_goal` / `probe_concept_mastery` 引导，且相关工具不可用）。
2. **开启后走引导式**：Settings 勾选后（`guided_learning=true` 持久化），同句“我要学分数”走慢流程：`decompose_learning_goal` →（若 `too_broad` 则引导细化；若 `suitable` 则 `probe_concept_mastery` ≤6 题）→ `assess_probe_answers` → `create_learning_plan` → `advance_learning_plan(start)`，且 `buildSystemPrompt` 含「学习请求处理准则」与 `plans_summary`，相关工具集已注入可用。
3. **关闭后回落**：再次取消勾选后，同句请求不再触发 `decompose/probe` 分支且相关工具不可用，回到快速路径（全量回落）。
4. **持久化**：`PUT /api/config/:userId/content-gen` 写入 `config.json`，刷新后 `loadConfig` 回显正确；其余 `content_gen` 字段（`intro_generation_mode`/`batch_mode` 等）不被重置。
5. **UI**：Settings 面板有 Checkbox/双按钮 + 标题“引导式系统学习” + 提示“结合个性化...速度较慢”；桌面端与移动端均可见可切换；`data-testid` 可测。
6. **i18n 三语言**。
7. **回归**：`node scripts/test.mjs smoke` 全绿（含 `shared/src/schemas/config.test.ts` 与 `SettingsPanel` 相关用例）；`npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend && npm run build -w @knowledge-world/frontend` 全绿。
8. **全量控制**：开关关闭时，准则、上下文、工具集等所有引导式相关注入均不生效；开启时全量生效。不存在“工具仍注册仅 prompt 变化”的半切换。

**代码质量验收（必审，与功能同权）：**

9. **单一职责与文件拆分**：为单独功能创建单独文件，单文件不超过 300 行，单一职责；禁止将开关逻辑、上下文注入、配置读写等不同职责塞入同一巨型文件。
10. **类型安全**：全项目禁止 `any`，最小化 `unknown`，优先精确类型、可辨识联合（discriminated union）、`readonly`；所有 `async` 函数显式错误处理，禁止不安全的类型断言。
11. **可维护性与可读性**：优先可组合的函数式设计，避免深层继承与隐藏副作用；业务逻辑与 UI 框架分离，领域/基础设施/表现层边界清晰；显式依赖注入，无循环依赖。
12. **命名与风格**：命名清晰一致，格式统一，注释精简必要；跨平台路径统一用 `path.join()`，平台分支集中在适配层；前端禁止 `require()`，全量 ESM `import`/`export`。
13. **无冗余与无死代码**：不引入不必要的抽象与新依赖，不复制既有逻辑，不产生死代码；配置开关的区分点分支保持最小化，公共链路复用。

---

*本提示词已包含原流程 commit 证据（`f9efc5e` 快速 vs `c1698a0` 引导式）与约束，可直接投喂编码 Agent 按 `dev-with-tdd-review` 流程实现。*
