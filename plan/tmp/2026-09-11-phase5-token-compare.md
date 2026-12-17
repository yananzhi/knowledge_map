# Phase5 token 对比留档：BASE 瘦身改前改后（run1 系统）

> 日期：2026-09-11 ｜ 分支 dev ｜ 口径：空上下文（无选中节点/无画像/空地图）+ `simple/auto/diagram`；
> 字符数实测（tsx 直引模块），token 估算 = chars ÷ 3.5（沿 handoff 约定）。
> 测量脚本一次性（未进仓库）：`phase5-baseline.mjs`（BASE + withGuided + buildSystemPrompt(false/true) + manifest + protocol + run1 工具集形状）。

## 1. 改前 → 改后

| 项 | 改前 chars | 改后 chars | 差值 | 改前 estTok | 改后 estTok |
|---|---|---|---|---|---|
| BASE_SYSTEM_PROMPT（358→210 行） | 13758 | 8795 | **−4963（−36%）** | 3931 | 2513 |
| withGuided(BASE)（ON 态基底） | 15278 | 10315 | −4963 | 4365 | 2947 |
| run1 buildSystemPrompt(false) | 14814 | 9851 | −4963 | 4233 | 2815 |
| run1 buildSystemPrompt(true) | 16334 | 11371 | −4963 | 4667 | 3249 |
| manifestSection（双 Skill，未动） | 347 | 347 | 0 | 99 | 99 |
| protocol（双 Skill，未动） | 289 | 289 | 0 | 83 | 83 |
| **run1 FULL 系统（false+manifest+protocol）** | **15452** | **10489** | **−4963（−32%）** | **4415** | **2997** |
| run1 工具定义（description+inputSchema） | 16936 | 17406 | +470（下沉成本） | 4839 | 4973 |
| run1 系统+工具合计 | 32388 | 27895 | **−4493（−14%）** | 9254 | 7970 |

## 2. 做了什么（与数字的对应关系）

- 删：BASE 内与 description/inputSchema 重复的工具使用说明（create_node node_id 规则+示例、update 系列参数罗列、
  get_node include 指导、edit_html/search_html/read_html_range/explore_html/review_animation 参数+命名规则+用量示例、
  修复策略重复注脚、merge/add_intermediate 示例、lookup 触发场景+链接格式）→ −5400 余字符。
- 沉：parent_id 学科规则+学科归属表 → create_node description；合法转换+测验依据 → update_status description；
  回答链接格式 → lookup_manual description → +470 字符（工具定义侧）。
- 留：策略与内容规范一字未动（角色开头、## 工具使用规范锚点、parent_id 跨学科拦截+两处 ask_user 强制句、
  HTML 内容规范、语言守则、quiz 两步规范、CSS 清单、intro 要求、多页策略、运行限制、node_type、FAQ 速查）。
- 未动：双 Skill manifest 措辞（C-S2R 24 条不重跑）、instructions、准则区块。

## 3. 结论

- 普通聊天零负担保持：run1 工具 27 个，学习工具 0、batch 工具 0（C1/C2 懒加载未受影响）。
- 本次 BASE 削减 4963 字符 ≈ **C3 plans 块（约 360 字符）的 13.8 倍**，run1 FULL 系统 −32%，系统+工具合计 −14%。
- hash：ON 态 `8d36a677…` → `e7b96a48…`（guided-learning-hash.test.ts 已重基线+日期注释；录制冻结推迟，最后统一重录）。
- 行为验证：mock（smoke）+ 9 条 skill 探针重跑见本 session 提交记录。
