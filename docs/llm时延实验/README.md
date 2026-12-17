# LLM 时延实验

> 目标：摸清楚"什么参数下大概需要多长时间"，找到时延基本可用的参数组合；
> 支撑"用户可配置思考模型"功能（不同模型支持不同的 thinking 参数，需逐个实测）。

## 实验纪律（2026-10-11 定）

1. **2 分钟熔断**：单轮 thinking/总耗时超过 2 分钟即中止，不再枚举"预期更慢"的参数。
   核心思想：我们要的是**可用组合**，不是慢速排行榜。
2. 每组实验必须记录：模型、代理/网关、协议、输入 tokens、输出 tokens（含 reasoning）、
   输出上限、thinking 参数、TTFT、总耗时、finish 原因、线上传输形态（thinking 是否 stream）。
3. 实验脚本能复现：脚本与重建方法随实验报告一起存档（见各实验文件"复现"节）。

## 模型与参数支持矩阵（实测结论汇总）

> 细则见各实验文件；"—" = 未测。`effort` 指 chat 的 `reasoning_effort` / responses 的 `reasoning.effort`。

| 模型（协议/代理） | 默认 | 关闭开关 | 档位词汇 | 上限字段 | null | 备注 |
|---|---|---|---|---|---|---|
| deepseek-v4.1-flash（chat，opencode） | 思考，无上限（339~25k） | `effort:none` 或 `thinking:disabled`（二选一，同传 effort 胜） | none/minimal/low/medium/high/max/xhigh，乱写 400 | `max_tokens` | 按默认，不报错 | 实验 1、2 |
| muse-spark-1.3-contributor（responses，opencode+代理） | 基本不想（0~31） | 无（不需要） | minimal/low/medium/high/xhigh/max，无 none | `max_output_tokens`（`max_tokens` 400） | 已知参数可，已知外一律 400 | 只走 responses；`thinking`/`reasoning_effort` 参数不存在 |
| （其它模型） | — | — | — | — | — | 参考 deepseek-harness 的 catalog 做法 |

## 实验索引

| 编号 | 日期 | 主题 | 结论一句话 |
|---|---|---|---|
| [实验 1](实验1-review子代理慢轮次-2026-10-11.md) | 2026-10-11 | review 子代理 30 分钟慢轮次根因 | 推理模型在 40k 上下文中一轮想 8k~25k tokens；输出上限默认 100000 且 openai 协议无 thinking 约束；thinking 被代理缓冲不透出 |
| [实验 2](实验2-thinking参数矩阵-2026-10-11.md) | 2026-10-11 | deepseek/muse-spark thinking 参数矩阵 | 两模型镜像相反：deepseek 默认想（要约束）、muse 默认不想（按需加深）；muse 只认 responses 拼写，未知参数一律 400 |

## 复现脚本（随报告同址归档）

本目录即实验脚本的归档位（纪律 3）；均为一次性实验脚本，**不在构建/测试链内**。

| 脚本 | 对应实验 | 运行位置与依赖 |
|---|---|---|
| [exp-local-matrix.mjs](exp-local-matrix.mjs) | 实验 2 | 本机项目根；纯 node 无依赖；Key 只从本机 `config.json` 读、不打印 |
| [exp-think-matrix.mjs](exp-think-matrix.mjs) | 实验 2（服务端同款） | 服务器；纯 node，raw fetch 精确控制线上传输字段 |
| [exp-review-thinking.mjs](exp-review-thinking.mjs) | 实验 1 | 服务器 `packages/backend/` 下；依赖后端 `createModel` 与服务端 raw log |

## 待排实验

- [x] deepseek 系：`reasoning_effort` + `thinking:{type}` 组合矩阵 × 输入规模（实验 2）
- [x] muse-spark：同上矩阵 + `null` vs 省略的行为差异（实验 2）
- [x] 输出上限扫描：结论是不值得追（拐点只在 stochastic 大思考时出现；且截断 thinking 会断轮，见实验 1 capped 组）
- [ ] 其它模型：按 deepseek-harness 的 catalog 思路，只做 small 输入支持探测
