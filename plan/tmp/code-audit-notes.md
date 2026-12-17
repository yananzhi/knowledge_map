# 代码审计笔记

## 进度

- 已处理文件 1-49（packages/backend/scripts/ + packages/backend/src/agents/ 大部分）
- 当前文件 50: packages/backend/src/agents/tools.ts (3062行，需分段读)
- 修复总计: 17 处（agent-flow.ts 4, cross-func-c6 2, c7 2, c8 2, guard.ts 2, review-animation-agent.ts 3, test-context.ts 2）

## 规则 D 记录项（仅记录不修复）

- agent-flow.test.ts: 大量 as any、文件超300行(1635行)
- agent-flow.ts: 大量 as any、文件超300行(1063行)
- context.test.ts: as any(line249)、文件超300行(359行)
- context.ts: 文件超300行(719行)
- cross-func-c1/c6/c7/c8.test.ts: 类型断言、文件超300行
- generate-chat-guidance.ts: as any、文件超300行(400行)
- generate-node-guidance.ts: as any、文件超300行(310行)
- guard-config.ts: 类型断言(line260)
- guard.test.ts: 文件超300行(567行)
- guard.ts: as any、文件超300行(475行)
- html-search.test.ts: 文件超300行(746行)
- html-search.ts: 文件超300行(748行)
- llm-text-utils.ts: as T 类型断言
- manual-index-data.ts: 文件超300行(336行)
- mock-llm.test.ts: as any
- mock-llm.ts: 大量 any
- quiz-evaluate.test.ts: 类型断言、文件超300行(320行)
- quiz-evaluate.ts: 大量 as any、文件超300行(911行)
- quiz-extract.test.ts: 文件超300行(307行)
- review-animation-agent.ts: 文件超300行(460行)
- sse-helpers.test.ts: as any(line66)
- sse-helpers.ts: as any/类型断言
- test-context.ts: as any(line65,68)
- tools.test.ts: 类型断言、文件超300行(1457行)

## 回归记录

（审计中追加）

## 编译失败回退记录

（审计中追加）

