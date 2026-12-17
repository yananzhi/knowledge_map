# S7 拆分：page-gen spec + selfCheckMode（拆 4 小步）

> 父任务：plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md 的 S7
> S7 太大，拆成 4 个独立小步，每步单测可过，不保证端到端完整可用（dispatch_child 留 S9）。

## S7 原始定义

page-gen spec（plan→create→edit→self_check）+ selfCheckMode（off/auto/always）配置 + Playwright 自检走它。
依赖 S6（Orchestrator）。59-animation-completion 回归 + 新 page-gen real 用例。

## 拆分原则

- 每步独立、可验证（单测过，不强求端到端可用）
- 步间不保证完整可用性，但每步本身自洽
- dispatch_child 嵌套留 S9，S7 的 page-gen spec 不含 dispatch_child

## 4 个小步

### S7a：selfCheckMode config 字段 + schema 升级 + migrator

**产出**：
- shared/schemas/config.ts 加 `self_check_mode: z.enum(["off","auto","always"]).default("auto")`（对齐 review_animation_mode 模式）
- 递增 CURRENT_DATA_VERSION（8→9）
- 新 migrator（v8→v9：给已有 config 补 self_check_mode 默认值）
- shared/schemas/config.test.ts 加默认值/拒绝无效值测试
- backend migrator 升级测试

**验证**：schema 单测 + migrator 升级测试 + tsc
**依赖**：无（纯数据层）
**独立可验证**：是

### S7b：self_check 工具（Playwright 校验薄封装）

**产出**：
- agents/sub-agent/self-check-tool.ts：buildSelfCheckTool(htmlPath/nodeId) 返回 AI SDK tool，execute 调 validateHtmlWithPlaywright
- 单测：mock validateHtmlWithPlaywright 返回通过/失败，断言工具返回结构

**验证**：单测（mock Playwright，不真跑浏览器）+ tsc
**依赖**：无（独立工具）
**独立可验证**：是

### S7c：page-gen spec 骨架（buildSystemPrompt + buildTools + 注册）

**产出**：
- agents/sub-agent/page-gen-spec.ts：page-gen spec 定义 + 顶层 registerSubAgent
  - buildSystemPrompt：plan→create→edit→self_check 流程提示词
  - buildTools：get_node/create_node/edit_html/search_html/read_html_range/self_check（不含 dispatch_child）
  - maxSteps=25，thinkingMode=undefined（page-gen 需思考）
  - resultParser：根据 self_check 结果标 completed/failed
- 单测：spec 注册 + buildTools 返回正确工具集 + buildSystemPrompt 含流程提示

**验证**：单测（stub，不跑真实 LLM）+ tsc
**依赖**：S7a（selfCheckMode 开关）+ S7b（self_check 工具）
**独立可验证**：是（spec 注册 + 工具集结构断言）

### S7d：page-gen 薄壳 + 端到端单测

**产出**：
- agents/page-gen-agent.ts：薄壳（对齐 explore/review 薄壳模式），保留对外 Input/Result 签名，内部调 runSubAgent
- 单测：mock LLM 跑 plan→create→edit→self_check 流程，断言状态机 + 落盘
- Orchestrator 的 dispatchSubAgent 加 page-gen 分支（走 runSubAgent，非薄壳——因 page-gen spec 自包含）

**验证**：单测（mock LLM + mock Playwright）+ tsc + smoke
**依赖**：S7c
**独立可验证**：是

## 不在 S7（留后续）

- dispatch_child 嵌套（S9）
- 59-animation-completion real 回归 + page-gen real 用例（可选，看进度，S7d 后单独跑）

## 验证

每步：单测 + tsc。S7d 后跑 smoke。real 用例（59 回归 + 新 page-gen）S7d 后单独跑。
