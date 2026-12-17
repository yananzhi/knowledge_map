# 正交设计 — learning-planner 最小实验原型（2026-08-18）

任务：`decomposeLearningGoal(goal)` 一次 LLM 调用产出 Plan 骨架（overview + prerequisites + concepts + applications），
Zod 校验 + 语义校验 + fallback。真实 LLM 3 用例（勾股定理 / 分数加法 / 光合作用）验证拆解质量。

## 正交维度

| 维度 | 取值 |
|---|---|
| LLM 输出形态 | 合法 JSON / 带 ```json 围栏 / 前后夹杂文字 / 非 JSON / 截断 |
| 结构校验 | overview.purpose 空；prerequisites 数量越界（<2 或 >5）；concepts 越界（<3 或 >8）；applications 空 |
| 引用完整性 | depends_on 指向不存在概念；parent_id 指向不存在概念；applications.involves 指向不存在概念 |
| 前置与概念关系 | 前置都在 concepts 中（正常）；前置有概念不在 concepts 中（需归一化或 fallback） |
| is_prerequisite 标记 | 前置概念 → true；目标概念（concepts 末位）→ false |
| knownConcepts | 未传 / 传空数组 / 传已掌握概念（prompt 注入，不强制 LLM 遵守） |
| LLM 调用结果 | 成功 / 抛错（网络/5xx）/ 返回空文本 |
| 目标概念归一化 | goal 带"学习/学会/掌握"前缀需剥离 |

## 测试用例选择（维度覆盖）

### 纯函数/单元（不调 LLM，用 mock model）
1. fallback：LLM 抛错 → isFallback=true，concepts 仅目标概念
2. fallback：LLM 返回非 JSON → isFallback=true
3. 合法输出（勾股定理样例）→ 四段齐全、is_prerequisite 正确、引用完整
4. 围栏 JSON（```json ... ```）→ 正常解析
5. depends_on 引用不存在概念 → fallback
6. applications.involves 引用不存在概念 → fallback
7. 前置概念不在 concepts 中 → 归一化补入 concepts 头部
8. goal 带"学习"前缀 → fallback 概念名剥离前缀
9. knownConcepts 注入 prompt（断言 prompt 含已知概念名）
10. 空 goal → fallback（不发 LLM 或 fallback）

### 真实 LLM（test-real，3 用例，录制回放）
- 勾股定理：断言含"直角"类前置、DAG 合法、purpose 非空、applications≥1 且 involves 合法、schema 通过
- 分数加法：断言含"通分/约分/分数"类前置
- 光合作用：断言含"叶/能量/植物"类前置

## 高风险边界
- JSON 提取复用 `extractJSONObject`（围栏/大括号匹配/截断）
- 一次 streamText，anthropic 协议关 thinking，maxOutputTokens≥4096
- fallback 永不抛错（LLM 失败不阻断调用方）
