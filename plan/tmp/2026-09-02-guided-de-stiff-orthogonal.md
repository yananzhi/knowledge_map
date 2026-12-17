# G3 引导式去僵化 orthogonal design

> 目标：把 7 步强制流水线改为“计划是可变对象，探测/分解按需”的原则驱动。
> 范围：context-prompts 重写 + learning-tools 加 update_learning_plan + probe 补 coverage + 描述按需化。
> 非目标：quiz 自动推进（后置）、前端。

## 维度

| 维度 | 取值 | 说明 |
|---|---|---|
| D1 prompt 形态 | 旧7步顺序 vs 新能力+原则 | 去“不要跳步”，加能力清单 |
| D2 decompose 调用时机 | 目标明确直建 vs 太宽才分解 | 描述加“画像充足可跳过” |
| D3 probe 调用 | 画像充足跳过 vs 未知才探测 | 描述加按需，返回 coverage |
| D4 probe 返回 | 含 profile_coverage{total,pass,gap,unknown} | LLm 可见阈值 |
| D5 update_learning_plan 增删改 | 增概念/删概念/改 depends_on/改 purpose | 透传 updatePlan+sanitize |
| D6 update 非法 | 空 planId/未命中/终态锁定 | error |
| D7 advance 收窄 | 仅 start/pause/resume/abandon 为状态机，任务进度建议走 update | 描述提示 |
| D8 计划复用 | 有 active 同目标续学不重建 | 保持 create 复用 |
| D9 建页直达 | 明确目标不经 decompose 直接 create+start | fallback 单概念 |
| D10 工具元属性 | update 非 readOnly, 非 silent | 写盘 |

## 高风险

- 非法 depends/parent 环悬空被 sanitize 剔除
- 空概念/前置过滤
- 终态 completed/abandoned 拒绝 update
- 并发 update vs probe/assess
- 向后兼容：旧 advance 的 task_done 仍可用

## 组合

- D1-D4 提示词+probe 3例
- D5 4例 (增删改重排)
- D6 2例, D7 1例, D8 1例, D9 1例
- 总 12-14 路径
