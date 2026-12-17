# m9-canary.md — M9 金标原始值 + 人工核对记录（§11-6 凭证）

> 原始值：`m9-canary-{batch,learning,recap}.json`、`m9-order-triples.json`（同目录）。
> 以下为人工核对结论（2026-09-17，改动前基线，当时生产代码 = M8 已合入）。

## canary（全 turn，改动前）

| trigger | steps | 首步 key 数 | run2 key 数 | assistant | 激活 | done |
|---|---|---|---|---|---|---|
| batch | 4（run1×2 + run2×2） | 26（BASE25+activate，末位） | 29（BASE+4 batch，无 activate） | 2 | [batch] | 1 |
| learning | 4 | 26 | 37（BASE+8+3+activate，activate 末位） | 2 | [learning] | 1 |
| recap | 5（run1×2 + run2×3） | 26 | 25（=BASE，零新工具） | 2 | [recap] | 1 |

- 首步三元组三条互不相同（prefix 不同）且 learning/recap 首步 systemHash 相同
  （同为 run1 形状）——符合预期（run1 system 与触发文本无关）。
- 主 turn 过滤器（无 phase/task_id）已验证：改动前首版金标曾混入后台 review 行
  （batch 6→7 行抖动），过滤后连续 2 次自检全绿。
- `toolKeysByStep` 尾部 `[],[]` 为 title/guidance 复用主 mock 的空工具调用，
  确定性出现（两次 DUMP 一致），不参与装配判定但计入序列锁。

## order triples（工厂级，改动前）

- S0/S1/S4 systemHash 相同（同 run1 公式）；S0 与 S7 toolsHash 相同（同为 BASE 集合）；
  S1 toolsHash 唯一（含 activate）；S2/S3 systemHash 相同（同 run2-learning 公式）；
  S4 toolsHash 唯一（缺 review_animation）。key 数：25/26/34/37/25/25。
- S5/S6（29 件）随 T3 落（需 loadSkills 新字段，T2 时编译不过）。

## 现场确认结论（M9 §10，执行中逐条）

- §10-2 工厂自建 registry 注册序：**统一为表序 batch→learning→recap**。
  依据：无既有用例断言工厂自建 registry 的 manifest 行序（仅 includes/自等），
  生产路径恒走 agent-flow 预建 registry；统一后只有一个序，心智负担最低。
- §10-3 工厂 import 探针：learning/bridge/batch-job 三工厂均不 import agent-flow
  或 tools/index（已 grep），assembly-table 引用它们无环；另实跑加载验证通过。
- §10-6 createAgentTools 形参：以源码 `:109-138` 为准（注释自称 16/17 参，实际
  skillBatch=13、skillLearning=14、parentTraceCtx=15、sessionId=16），新增能力一律
  走 SkillBatchWiring 追加字段（T3 照此执行）。
- §10-11 别名粒度：方案 (a)（loadSkills 按 Skill 名全量展开；别名按 loader id 单选），
  S2=34（别名 8 件）与 S3=37（全量 8+3）已分别锁死。
