# 执行计划 B：嵌套 dispatch_child 缺 runtime（方向 B）

> 日期：2026-09-10 ｜ 输入：`plan/嵌套dispatch-child缺runtime-上下文.md` ｜ 状态：待实施
> 原则：只修报障路径（嵌套 page-gen），不动正常路径一字一行行为。

## B0. 方向决策：B（自举派），理由三条

1. **先例一致**：同目录 `animation-gen-spec.ts:127` 已是 `selfCheckMode ?? "auto"` 自举；
   page-gen 与之对齐是"补一致性"不是"创新静默默认"。
2. **影响面可证最小**：`throw` 今天只在 runtime 缺失时触发，而 runtime 缺失**仅发生**
   在嵌套直调路径（薄壳 `page-gen-agent.ts:101` 永远填 `selfCheckMode`）。所以 B 只改变
   "今天 100% 失败"的路径行为，正常路径零行为变化——反驳原文档对 B 的唯一顾虑。
3. **A 的信息根本不存在**：A 要求 dispatch-child 决定 selfCheckMode 取值，但父的
   selfCheckMode 是父 config 语境，config 值才是正源。查 `page-gen-agent.ts:8`：
   "读 config 的 selfCheckMode（S7a 开关）传给 runtime"——正源是用户 config，不是父
   runtime。A 若从父继承会把父配置漏到子；若读 config 则 dispatch-child 要新依赖
   config 管道。都不如 B 干净。且 `createdNodeIds ??= []` 已就绪，无需额外动作。

## B1. 改动清单（按文件，共 3 处 + 注释修正）

1. **`agents/sub-agent/page-gen-spec.ts` → `pageGenRuntimeOf`（约 L142）**
   ```ts
   // 嵌套直调（dispatch_child）不填 runtime：selfCheckMode 回落 auto（与 animation-gen
   // 对齐，R3-V1-R4 实证：缺失即 100% 秒失败，回落严格优于现状）。正常薄壳路径永远
   // 带值，此分支永不触发，行为不变。
   ```
   实现：`if (!rt || !rt.selfCheckMode) return { selfCheckMode: "auto", createdNodeIds: [] };`
   注意 `PageGenRuntime` 类型要求 `createdNodeIds: string[]`，回落对象必须带上（空数组），
   且 `htmlPath` 保持 undefined（create_node 成功后照常回填，现有逻辑不变）。
2. **`agents/sub-agent/dispatch-child-tool.ts:252-256` 注释修正**：删掉错误断言，
   改为"child 的 runtime：不填——各 spec 缺失时自举（animation-gen/page-gen 默认 auto；
   review 从 inputs.nodeId+htmlFilename 重建；explore bodyContent 无法默认，走正常薄壳路径）"。
   > 后续（2026-10-04）：review 已补上自举（`bootstrapReviewRuntime`）；**explore 也已
   > 走方向 A 修好**（`SubAgentSpec.buildRuntime`，dispatch_child 建节点前装配）。
   > 见 `plan/嵌套dispatch-child缺runtime-上下文.md` §5。
3. **明确不出范围**：explore-spec `bodyContent` 缺失 throw、review-spec 路径类 throw
   **本次不动**（缺的是内容/路径，无法默认；属同类后续项，记入 B4 回归备注，不在本计划）。
   > 后续（2026-10-04）：两者均已修复（review 自举、explore 用新的 `buildRuntime` 契约）。
   > 本计划原文保留作历史记录。

## B2. 回滚点

- `pageGenRuntimeOf` 改回 `throw` 即回（单点）。

## B3. Harness（TDD：先红后绿）

1. 先写**失败复现单测**（mock，秒级）：直接调 `pageGenSpec.buildTools` 传无 runtime
   input（即嵌套形状）→ 断言当前行为 throw（红）→ 修完断言工具集正常返回（绿）。
   位置：`page-gen-spec.test.ts` 追加 describe（现有 importing/MAP 初始化模式复用）。
2. **嵌套真跑 mock 用例**（文档点名要求）：经 `dispatch_child` execute 派 page-gen child，
   parent input 带 mock model（首轮返回 `create_node` 合法调用，次轮文本收尾），math
   学科 seed → 断言：child completed、child artifacts.updatedNodeIds 非空、节点落盘、
   父 batch 回填 child 结果。位置：`dispatch-child-e2e.test.ts` 追加（T6 同文件，
   fixture/seed 模式复用）。
   - 注意 mock model 轮次消费：parent 与 child **各用独立 mock 实例**（P0 实验报告教训：
     同实例跨 run 续消费会串台；parent 的 mock 只走 depth 检查+缓存逻辑不调 LLM 亦可，
     但为简单起见 parent 直接调 execute，model 仅 child 用）。
   - `create_node` 合法 args：parent_id=math（seeded）、node_id=合法 kebab、label/html 必填。
3. 回归：`dispatch-child-e2e` 全文件（T6 在内）+ `page-gen-spec` 全文件 + sub-agent 全套。

## B4. 回归门与备注

- 后端 mock 全套 + smoke 全绿。
- 备注（进 Loop 日志，不修）：explore/review 嵌套仍 throw（内容型字段无法默认），
  属同类后续项；若将来 planner 高频 dispatch_child 建页/探查，再立项。
