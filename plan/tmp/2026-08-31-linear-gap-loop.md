# 74 闭环：一元一次方程 gap 全错 → 先学前置

目标：`我想学一元一次方程` 拆出含间接技能（分数/去括号/合并同类项等）的前置，摸底全选“我不会”后，`next` 与首个 `create_node` 必须指向前置而非目标本体。

分支：
- gap≤2且同学科 → 保留当前 plan，`computeNext` 保证缺口排首
- gap≥3且跨学科/自成0101单元 → 用 `narrowing_suggestions` 建议为该前置新建学习计划（再调 decompose+create_learning_plan），不硬塞

实现：
1. `learning-planner.ts:131` 已有 2-3层，再加标注“是否可独立成单元”
2. `context-prompts.ts:383` 步骤5细化为上述分支，`assess` 后先建议先补前置再 `advance(start)`
3. 兜底：`gap≥3且跨学科` 时 `learning-tools` 阻断直接 `create_node` 目标本体

用例：`74-learn-linear-equation-prereq-gap` 2步（学一元一次方程→全选我不会），`mode:real` 走 `test-config.json` 代理 `ox-alpha-free`，`mixed-cache-test` 回放，断言 `next.ref != 一元一次方程` 且 `tool_calls` 含 `probe/assess`。
