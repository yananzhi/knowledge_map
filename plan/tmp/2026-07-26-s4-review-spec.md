# S4：收编 review-animation → review spec

> 所属：plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md 的第 4 步（S4a/S4b/S4c）
> 总设计：plan/长程任务编排-设计文档.md

## Context

S3 把只读 explore 收编进通用 SubAgentRunner，验证了 runner 能驱动真实 spec。
S4 收编读写子 agent review-animation（664 行，最复杂的现成子 agent）。
review 有三参化（animation/quiz/full-page）、edit_html 工具含闭包状态、方案C守卫、onTiming/rawLog——
收编后这些分别落到：spec 的 buildSystemPrompt/maxSteps 据 reviewType 参数化、edit_html 走 buildTools + runtime 可变容器共享 editsApplied、
守卫独立模块 quiz-guard.ts + TDD、onTiming/rawLog 由 runner 统一（S2 已实现，review 不再自己写循环）。

## 设计决策（已确认）

1. **runtime 可变容器共享 editsApplied**：runtime 是 Readonly 外层，内部对象可变。薄壳放 `reviewState:{editsApplied:0}`，edit_html execute 递增、resultParser/薄壳读。单一可变源，同次 runSubAgentLoop 内顺序执行无并发问题。
2. **passed/editsApplied 传递用选项C**：editsApplied 走 runtime 容器，passed 走 report 文本正则（`includes("审核通过") && !includes("审核发现问题")`，逐字同现状:545）。不扩展 SubAgentRunResult（passed/editsApplied 是 review 专属，不污染通用类型）。
3. **守卫独立 quiz-guard.ts**：守卫纯函数（detectProtectedFunctionOverrides/isQuizNode），review-spec.ts import。page-gen/animation-gen 后续也用。
4. **thinkingMode=undefined**：runner 不设 thinking 选项，用模型默认——review 是审核任务需思考，与现状一致（explore 是 disabled，不同）。
5. **error part 增强非回归**：runner 主动抛 error part → status:"failed"（现状吞掉误判 completed）。review-animation-agent.test.ts 4 测试迁移后全过（都不测 error 路径）。
6. **新建 review-spec.test.ts，删 review-animation-agent.test.ts**：对齐 explore-spec.test.ts 模式，通过薄壳端到端验证。
7. **不新建 test-real**：80/81/82/83 only-cached 回归即可（prompt 逐字搬移无语义变化）。

## 改动清单

| 文件 | 改动 |
|---|---|
| `sub-agent/quiz-guard.ts`（新） | 守卫从 review-animation-agent.ts:197-255 搬出：PROTECTED_FUNCTION_NAMES/PATTERNS/QUIZ_NODE_TYPES + detectProtectedFunctionOverrides(bodyContent):string[] + isQuizNode(nodeType):boolean |
| `sub-agent/review-spec.ts`（新） | reviewSpec 定义 + 顶层 registerSubAgent；搬入 ReviewType/REVIEW_TYPE_MAX_STEPS/buildReviewSystemPrompt/editHtmlToolSchema；buildSystemPrompt/buildUserPrompt/maxSteps 据 reviewType 参数化；buildTools = htmlTools + edit_html（含守卫，闭包从 runtime 取 reviewState/htmlPath/nodeDir）；resultParser 读 runtime.reviewState.editsApplied 产 artifacts |
| `review-animation-agent.ts` | 薄壳化：保留 Input/Result 签名不变，内部改调 runSubAgent；预读 HTML 路径塞 runtime.htmlPath/nodeDir/reviewState；适配返回（passed 从 report 文本算，editsApplied 从 runtime 读） |
| `sub-agent/review-spec.test.ts`（新） | 10 单测：4 迁移（raw-log/perStepTiming/onTiming/skip）+ 4 守卫 TDD（拒绝/放行非quiz/放行quiz非保护/fail-open）+ maxSteps三参 + model抛错 |
| 删 `review-animation-agent.test.ts` | 测试迁移到 review-spec.test.ts |

**不改**：html-tools.ts（调用方契约不变，已传 rawLog/llmConfigMeta/onTiming）、shared-html-tools.ts、runner.ts、types.ts、agent-flow.ts。

## 关键文件
- review-animation-agent.ts:197-255（守卫，搬出）
- review-animation-agent.ts:298-379（edit_html 工具，搬到 review-spec.ts buildTools）
- review-animation-agent.ts:412-662（循环，删——runner 已有）
- file-edit.ts:144（applyEditWithValidation）
- html-templates.ts:35（buildHtmlDocument）
- map-service.ts:388（MapService.addHtmlFile）

## 验证

```bash
cd packages/backend
node --import tsx --test src/agents/sub-agent/review-spec.test.ts
node --import tsx --test src/agents/sub-agent/explore-spec.test.ts
node --import tsx --test src/agents/sub-agent/runner.test.ts
node --import tsx --test src/agents/sub-agent/registry.test.ts
npm run build -w @knowledge-world/backend 2>&1 | tail -5
node scripts/test.mjs smoke
```

完成定义：10 单测全绿 + tsc 通过 + smoke 全绿 → commit `[测试:smoke:passed]` → 进 S5
