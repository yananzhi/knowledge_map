# S3：收编 explore → explore spec

> 所属：plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md 的第 3 步
> 总设计：plan/长程任务编排-设计文档.md

## Context

S2 完成了通用 SubAgentRunner 核心循环（runSubAgentLoop），但还没驱动任何真实 spec。
S3 把最简单的只读子 agent explore-html-agent 收编进框架，验证 runner 能驱动真实 spec。
explore 是只读、不嵌套、最简单，作为框架的第一个真实实例。

## 三个设计决策（已确认）

1. **给 SubAgentSpec 加 buildUserPrompt 字段**（严格行为等价）
   - 现状 explore 手拼 prompt 含「HTML总行数」「探索深度（最多N步）」，runner 通用 buildUserPrompt 不含
   - 加可选 `buildUserPrompt?: (input) => string`，runner 优先用 spec 的，否则 fallback 通用 buildUserPrompt
   - S4 review 收编时也能用（review 有自己的 prompt 拼法）

2. **顺便接 raw-log 可观测性**（改 html-tools.ts）
   - 现状 explore 完全不写 raw-log；收编后从 html-tools.ts 透传 rawLog/llmConfigMeta/onTiming
   - 照 review_animation 的写法（html-tools.ts:632-650）搬过来
   - explore 也获得 raw-log + turnRegistry 计时归因

3. **explore-spec.ts 顶层副作用注册**
   - `registerSubAgent(exploreSpec)` 放 explore-spec.ts 顶部
   - explore-html-agent.ts 顶部 `import "./sub-agent/explore-spec.js"` 触发注册
   - import 副作用天然保证调用前已注册，幂等（Map.set 后注册者覆盖）

## 关键约束

- **bodyContent 不能走 inputs.constraints**（会被 buildUserPrompt 序列化进 prompt 污染）
  → 新增 `SubAgentRunInput.runtime?: Readonly<Record<string, unknown>>` 私有握手字段
  → runner 不消费、不进 prompt、不进 raw-log.request（注释写死契约）
- **html-tools.ts 调用方对外契约不变**：仍调 runExploreHtmlAgent 拿 {success,report,durationMs,tokenUsage}
- **ThoroughnessLevel 类型循环 import 解法**：在 explore-spec.ts 定义并导出，explore-html-agent.ts re-export
- **streamText vs generateText**：现状 explore 用 generateText，收编后走 runner 的 streamText（review 已生产验证等价，且 streamText 对 proxy 更兼容）

## 改动清单

| 文件 | 改动 |
|---|---|
| `sub-agent/types.ts` | SubAgentRunInput 加 `runtime?` 字段；SubAgentSpec 加 `buildUserPrompt?` 字段 |
| `sub-agent/runner.ts` | 优先用 spec.buildUserPrompt，否则 fallback buildUserPrompt |
| `sub-agent/explore-spec.ts`（新） | exploreSpec 定义 + 顶层 registerSubAgent；搬入 EXPLORE_HTML_SYSTEM_PROMPT + THOROUGHNESS_MAX_STEPS；导出 ThoroughnessLevel |
| `explore-html-agent.ts` | 薄壳化：保留 Input/Result 签名，内部改调 runSubAgent；预读 HTML 塞 runtime.bodyContent；适配返回 |
| `tools/html-tools.ts` | explore_html 工具 execute 加 rawLog/llmConfigMeta/onTiming（照 review_animation 搬） |
| `sub-agent/explore-spec.test.ts`（新） | 单测：成功/失败/tokenUsage/工具被调/model 抛错 |

**不改**：review-animation-agent.ts、shared-html-tools.ts、agent-flow.ts、runner 核心循环逻辑。

## 验证

```bash
cd packages/backend
node --import tsx --test src/agents/sub-agent/explore-spec.test.ts
node --import tsx --test src/agents/sub-agent/runner.test.ts
node --import tsx --test src/agents/sub-agent/registry.test.ts
node --import tsx --test src/agents/review-animation-agent.test.ts
node --import tsx --test src/agents/tools.test.ts
npm run build -w @knowledge-world/backend 2>&1 | tail -5
node scripts/test.mjs smoke
```

完成定义：单测全绿 + tsc 通过 + smoke 全绿 → commit `[测试:smoke:passed]` → 进 S4
