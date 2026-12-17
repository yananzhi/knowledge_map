# 2026-08-23 引导式系统学习开关（guided-learning toggle）

> dev-with-tdd-review Step 2 — 正交场景设计。基线 commit：`0bca5ca`（慢流程基线 `c1698a0`，快流程基线 `f9efc5e`）。

## Context（为什么改）

`c1698a0` 起「我要学 X」链路默认走引导式慢流程：`decompose_learning_goal` 判范围 → `probe_concept_mastery` 前置诊断（≤6 题问卷往返）→ `assess_probe_answers` 批量判定回写画像 → `create_learning_plan(probing)` → `advance_learning_plan(start)`。多轮 LLM 调用 + 问卷往返明显变慢，不适合只想快速建节点/看页面的用户。

本次改动：加一个 Settings 开关 `content_gen.guided_learning: boolean`（默认 **false**）。
- **false（默认）**：回到 `f9efc5e` 快速路径——不注入「学习请求处理准则」prompt 区块、不注入 `plans_summary` 上下文、不注册 7 个学习工具，LLM 直接 `create_node`（+ 可选 `html`）。
- **true**：完整引导式（现状行为）。

关键约束：**禁止两套流程复制**，只在三个区分点做条件分支，公共链路复用：
1. 系统提示词的「学习请求处理准则」区块（`context-prompts.ts`）
2. `plans_summary` 的 prompt 注入（`context.ts buildSystemPrompt`）
3. 学习工具集注册（`tools/index.ts createAgentTools`）

## 区分点与改动清单

| # | 文件 | 改动 |
|---|------|------|
| 1 | `packages/shared/src/schemas/config.ts` | `ContentGenConfigSchema` 加 `guided_learning: z.boolean().default(false)`（旧 config 缺字段自动回填 false） |
| 2 | `packages/backend/src/agents/context-prompts.ts` | 把「学习请求处理准则」区块从 `BASE_SYSTEM_PROMPT` 拆为独立常量 `GUIDED_LEARNING_CRITERIA_PROMPT`；`BASE_SYSTEM_PROMPT` 回到 `f9efc5e` 形态；导出纯函数 `withGuidedLearningCriteria(base)`（在 `## 工具使用规范` 前插入区块），buildSystemPrompt 与录制 hash 共用 |
| 3 | `packages/backend/src/agents/context.ts` | `buildSystemPrompt` 加第 5 参 `guidedLearning?: boolean`；true 时 `withGuidedLearningCriteria` 注入区块 + 保留 plans 段；false/缺省时不注入区块、plans 段不注入（全量控制） |
| 4 | `packages/backend/src/agents/tools/index.ts` | `createAgentTools` 加参 `guidedLearning?: boolean`（尾参）；`...(guidedLearning ? makeLearningTools(ctx) : {})` 条件装配；`review_animation` 删除逻辑不变 |
| 5 | `packages/backend/src/agents/agent-flow.ts` | `AgentFlowInput.guidedLearning?: boolean`；两处 `buildSystemPrompt(...)` 与 `createAgentTools(...)` 传透 |
| 6 | `packages/backend/src/routes/chat-send-routes.ts` | `resolveGuidedLearning(userId)`（默认 false，异常回落 false）；`agentInput` 传透 |
| 7 | `packages/backend/src/test-cases/_runner/run-case.ts` | case 级 `options.guidedLearning`（默认 **true**——保持历史录制/行为不变）；透传 `executeAgentFlow` 两处；content_gen 落盘补 `guided_learning`；`computeCurrentPromptHash` 用 guided-ON 态 prompt + `createAgentTools(..., true)`（保录制 hash 不失效） |
| 8 | `packages/frontend/src/services/api/config.ts` | `apiUpdateContentGen` payload 类型加 `guided_learning?: boolean` |
| 9 | `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx` | `guidedLearning` state + loadConfig 回读 + `handleSetGuidedLearning`（全量补传 6 字段）；既有 5 个 handler 的 payload 全部补 `guided_learning`（防 zod default 重置）；UI 加 checkbox（`data-testid="guided-learning-checkbox"`）+ 标题 + 11px #999 hint；SettingsPanel 为双端共享组件，一处覆盖桌面/移动 |
| 10 | `packages/frontend/src/i18n/{zh-CN,zh-TW,en-US}.json` | `settings.guidedLearning` + `settings.guidedLearningHint` |

## 正交维度

| 维度 | 取值 | 覆盖点 |
|---|---|---|
| D1 开关取值 | true / false（默认） | 所有注入点 |
| D2 config 形态 | 全新（无 content_gen）/ 旧（缺 guided_learning）/ 显式 true / 显式 false / 非法值（"yes"、1、null） | schema zod default + 拒绝 |
| D3 全量替换防重置 | 改 guided_learning 时其余 5 字段补传；改其余字段时 guided_learning 补传（6 个 handler × 双向） | SettingsPanel |
| D4 prompt 注入 | off：无准则区块、无 plans 段；on：区块在「工具使用规范」前、plans 段在；与 introMode/pageGenStyle/reviewMode 组合 | buildSystemPrompt |
| D5 工具注册 | off：7 工具全不存在；on：全存在；非学习工具不受影响；与 review_animation 删除正交 | createAgentTools |
| D6 端到端行为 | off：「我要学分数」直接 create_node；on：decompose→probe→assess→create_plan→advance | mock case + 既有 real case |
| D7 UI | 勾选/取消 → PUT 正确值；回显；旧 config 默认未勾；data-testid；双端共享组件 | SettingsPanel |
| D8 i18n | zh-CN / zh-TW / en-US 三语言 key 齐全 | i18n json |
| D9 持久化/回落 | PUT 写盘→回读；on→off 全量回落（prompt+plans+tools） | routes + agent-flow |
| D10 既有不回归 | 准则区块移出后既有断言改写；默认 off 时其余 buildSystemPrompt 行为不变；录制 hash 不失效 | context.test / runner |
| D11 路由层 | resolveGuidedLearning true/false/异常；replay 路径缺省 off（与其余 flag 一致） | chat-send-routes |

## 用例选择（Step 3，≥21，实际 31）

### A. shared schema（config.test.ts）— D2
1. `parse({})` → `guided_learning === false`
2. `parse({guided_learning: true/false})` 保真
3. 非法值（`"yes"`、`1`）抛错
4. 旧 config（content_gen 无 guided_learning）→ false（兼容）

### B. context-prompts（context.test.ts）— D4/D10
5. `BASE_SYSTEM_PROMPT` 不含「学习请求处理准则」区块（回归 f9efc5e）
6. `GUIDED_LEARNING_CRITERIA_PROMPT` 含六步关键词（decompose/probe/assess/create_learning_plan/advance）
7. `withGuidedLearningCriteria` 在「## 工具使用规范」前插入区块
8. 插入后字节序列 = intro → 区块 → 工具规范（位置正确）

### C. buildSystemPrompt（context.test.ts）— D1/D4
9. 缺省（undefined）→ 无区块、无 plans 段
10. `false` + plans_summary 非空 → 无区块、**无 plans 段**（全量控制）
11. `true` + plans 非空 → 有区块 + 有 plans 段
12. `true` + plans 空 → 有区块、无 plans 段（plans 段本来就条件于非空）
13. `true` + single-file + animation 组合 → 区块在、占位符已替换、单文件提示词在
14. `false` 时 SIMPLE_INTRO_PROMPT 等其余部分不受影响（回归）

### D. createAgentTools（tools.test.ts）— D5
15. 缺省/`false` → 7 工具均不存在
16. `true` → 7 工具均存在
17. `false` 时非学习工具仍在（create_node/search_html/plan_intro_page/evaluate_quiz_answers 等）
18. `true` + reviewAnimationMode="off" → review_animation 删除且学习工具在（正交）

### E. agent-flow 接线（agent-flow.test.ts）— D6/D9
19. `guidedLearning=false` → mock LLM 收到的 tools 不含学习工具
20. `guidedLearning=true` → tools 含学习工具 + systemPrompt 含准则区块

### F. 路由层（chat-send-routes 测试）— D9/D11
21. PUT content-gen `{guided_learning:true}` → POST chat → agentInput.guidedLearning === true
22. 缺省 config → agentInput.guidedLearning === false

### G. 端到端 mock case（test-cases）— D6
23. 新 mock case `guided-learning-off-fast-path`：「我要学分数」→ mock 直接 create_node；断言无 decompose/probe 调用、节点建成（runner 显式 `options.guidedLearning:false`）
24. on 路径由既有 real case `learning-entry-guidance`（runner 默认 guidedLearning=true，录制 hash 不变）+ C/D 层用例覆盖

### H. SettingsPanel（新 `SettingsPanel.guided-learning.test.tsx`）— D3/D7
25. loadConfig `guided_learning:true` → checkbox 勾选
26. `false` → 未勾选
27. 旧 config 无字段 → 未勾选（默认 false）
28. 无 content_gen → 未勾选
29. 勾选 → `apiUpdateContentGen` 传 `guided_learning:true` 且全字段
30. 取消 → 传 `false`
31. 防重置：改 intro_mode 时 guided_learning 不被重置；改 guided_learning 时 batch_mode 等不被重置

### I. i18n（frontend 测试）— D8
32. 三语言 JSON 均含 `settings.guidedLearning` + `settings.guidedLearningHint`（新增 `i18n-guided-learning.test.ts`）

合计 32 用例（≥21 硬门槛满足；每维度 ≥1；高风险维度 D2/D3/D4/D5 各有边界/非法/缺省用例）。

## 验证步骤

```bash
# 构建顺序（shared 必须先）
npm run build -w @knowledge-world/shared && \
npm run build -w @knowledge-world/backend && \
npm run build -w @knowledge-world/frontend

# smoke（含新增用例 + Step 5 子 agent 产出）
node scripts/test.mjs smoke
```

## 风险与注意

- **录制 hash**：`computePromptHash(BASE_SYSTEM_PROMPT, tools, ...)` 会因 BASE 拆区块 + 工具集变化而改变 → 必须让 runner 在 guided-ON 态计算 hash（区块拼回 + 7 工具注册），与历史录制字节一致，0-token 回放不失效。
- **replay 路径**：`replay-routes.ts` 不传 content_gen flags → guidedLearning 缺省 false，与其余 flag 处理一致，不改。
- **LearningPlanPanel 路由**：`learning-plan-routes.ts` 直接调 `LearningPlanService`，不依赖 agent 工具注册，开关关闭不影响面板查看/推进既有计划。
- **桌面/移动双端**：SettingsPanel 是共享组件（`useIsMobile` 只影响容器样式），一处 UI 改动双端生效。
- **content_gen 全量替换**：zod default 语义——前端 6 个 handler 必须补全字段，否则互相重置（batch_mode 已踩坑，本次 guided_learning 同坑）。
