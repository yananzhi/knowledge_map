# 终轮 Loop 计划：全量真机 ×5-6 轮查 bug（重录前最后一道门）

> 日期：2026-09-11 ｜ 位置：第 5.5 步（C6-1 后、最终重录前）｜ 状态：待执行
> 原则：提示词可改（录制已冻结推迟，重录覆盖一切）；修 bug 只修代码/harness，不改测试断言迎合；
> 每轮日志落盘（`plan/tmp/loop-final/`，gitignore），结论进 `validation-loop-log.md`。

## 0. 全量口径（约 120）

- 83 case 目录：`npm run test:real`（mixed 模式，约 79 tests：32 manifest 生成 + V1/V2/V3b/V4b/V5c/L4/cancel/probe/85 等手写）
- 85 在 mixed 下按纪律跳过；L4/探针正常跑
- mock 基线：`node scripts/test.mjs smoke`（每轮先跑，红则停）

## 1. Step 0：补 3 个新真机用例（缺口，C2/C5 设计已立项、harness 未建）

| 用例 | 内容 | 形态 |
|---|---|---|
| L1 | Skill 自然触发真机：无 hint 六主题 → activate learning（不断言落袋，只断路由+无乱调） | `test-real/l1-*` |
| L2 | 续学真机：进行中 plan +“继续学”→ list/get 对接不另起 | `test-real/l2-*` |
| L4-agent | 黄金链 agent 版：“系统学勾股定理，页面都建好”一次说完经 agent-flow（run1→run2→run3→后台） | `test-real/l4-agent-*` |

## 2. R1→R6 轮次（或到连续两轮全绿，提前收）

- 每轮：smoke → 全量 test:real（tee 日志）→ triage（新 finding / flake / 已知）
- 轮间修：代码 bug（TDD）+ harness 加固；提示词改动允许但必须记（影响最终重录基线）
- FLAKE 协议：同现象两次才记 finding；relay 503 雪崩整轮作废重跑
- V1/V4b/39 已知抖动项：每轮重点观察收敛情况

## 3. 出口

连续两轮全绿（含新 3 用例）→ 提示词冻结 → 最终全量重录 → only-cached 验证 → push。
