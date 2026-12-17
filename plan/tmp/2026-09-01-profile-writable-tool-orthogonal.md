# G2 画像可写 orthogonal design

> 目标：Agent 可按需写画像：`update_student_profile` 改 L1 + `set_concept_mastery/clear_concept_mastery` 改 L3 叶子弱覆盖；提示词补“每有实质进展评估是否更新”原则。
> 范围：`agents/tools/profile-tools.ts` 新增 3 工具常驻 + `agents/context.ts`/`context-prompts.ts` 提示词原则段。
> 非目标：plan 工具化（G3）、前端点改（后置）。

## 维度拆解

| 维度 | 取值 | 说明 |
|---|---|---|
| D1 update_student_profile 字段 | level / grade / preferred_difficulty / self_description / effective_explanations / struggle_topics / common_mistakes 任意组合 | 透传 patchStudent，部分更新 |
| D2 字段边界 | 合法 / 超长(>500) / 空串/空白 / 非法枚举 | StudentSchema.partial 校验 |
| D3 空 patch | 全空/空白归一后0字段 | 不写盘，返回现有画像 |
| D4 set_concept_mastery 入参 | subject+path+mastery 必填 / reason+ttl 可选 | setOverride 必填校验 |
| D5 path 定位 | 命中单级 / 命中多级(A.B) / 未命中 / subject不存在 | findLeafByPath 点分 |
| D6 mastery 枚举 | mastered/learning/weak 合法 / 非法值 / 大小写 | 仅3值合法 |
| D7 clear_concept_mastery | 命中已覆盖 -> 回派生 / 未覆盖 -> 仍回派生 / 未命中404 | clearOverride |
| D8 TTL | 缺省30d / 自定义ttlSeconds / 非法负数 | ConceptOverrideSchema ttl_seconds |
| D9 并发 | recordProbeEvidence 与 setOverride 同 user 串行 | runExclusive 队列 |
| D10 工具元属性 | write 非 readOnly/silent, 非 mapDirty | 写画像不触发地图脏刷新 |
| D11 profileService 缺失 | 有 / 无 | 优雅 error |
| D12 rawArgs 异常 | null / undefined / 非对象 | 防御 safeArgs |

## 高风险必覆盖

- 合法↔非法转换：非法 mastery/超长 self_description -> 400 风格 error，非 500
- 异常路径：空 patch 不写、path 未命中404、subject空串
- 空/初始：空画像下 set 需先 reconcile 生成骨架
- 幂等：同 mastery 重复 set 可重复
- 边界：self_description 500 边界、path 深层、ttl 边界
- 类型安全：无 any，inputSchema 枚举约束
- 状态：overridden true/false 切换，TTL 过期回退由服务层保障
- 并发：已由 profile-service runExclusive 保障，工具层不额外加锁

## 组合策略

- D1×D2×D3 3例
- D4×D5×D6 5例
- D7 2例, D8 1例, D9 1例, D10-12 3例
- 总 14-16 独立路径，以维度覆盖为门槛，非数量
