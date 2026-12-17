# M7 执行索引：五阶段 + 改良版 dev-with-tdd-review

> 同级设计文档：`../M7-会话级缓存命中率详细设计.md`（目标/决策/口径/测试总表以它为准，
> 本目录只管"怎么分阶段干"）。拿着本目录到新 session 执行，顺序 A → B → C → D → E。

## 阶段文档

| 阶段 | 文档 | T 项 | 交付一句话 |
|---|---|---|---|
| A 事实与归属 | `phase-A.md` | T0,T1,T2,T3 | 新 trace 落 agent 文件；旧路由 200 不变 |
| B 采集与口径 | `phase-B.md` | T4,T5 | 子 agent/planner 入账；口径定稿 |
| C 派生与读端 | `phase-C.md` | T6,T7,T8,T14,T10 | debug 端点返回三件套 + 全量列表 |
| D 用户与 UI | `phase-D.md` | T13,T15,T9 | 状态栏 + footer + Debug Section 可见 |
| E 收尾 | `phase-E.md` | T11（T12 可选） | 报表兼容、索引重建、归档 |

## 改良版 skill（各阶段统一执行，与母本的差异）

母本 `dev-with-tdd-review` 七步不变，唯改**验证范围**（用户 2026-09-16 定）：

1. **Step 1 baseline**：只跑 `node scripts/test.mjs smoke`（不跑 smoke-slow），记录基线。
2. **Step 6 verify**：`node scripts/test.mjs smoke` 全绿 **+ 本阶段新增用例文件显式跑一遍**
   （`node --test <新增文件…>`，不论是否进 manifest——重用例也一样显式跑，不纠结阈值）。
3. **manifest 注册（推荐非强制）**：新测试文件默认落 smoke-slow；本阶段的**快用例推荐顺手
   注册进 `scripts/smoke.manifest.json`**，让以后的 smoke 自动覆盖。最终 `pre-commit`
   本来就覆盖全量 mock，所以不注册也不影响最终门，只影响日常 smoke 的反馈面。
4. **Step 7 archive**：`plan/tmp/milestone-smoke-m7-{A,B,C,D,E}.log`
  （耗时/分 suite 计数/review 疑点结论/flaky 标注/重用例显式运行输出）。
5. **Step 2 正交设计文档**：`plan/tmp/{YYYY-MM-DD}-m7-phase{X}-*.md`，
   维度从各阶段文档的"正交维度"节展开，不得缩水。

## 最终门（E 完成后，一次性补全）

```bash
node scripts/test.mjs smoke        # 快圈重跑
node scripts/test.mjs smoke-slow   # 慢圈（含各阶段留下的重用例）
node scripts/test.mjs pre-commit   # 全量 mock（= smoke ∪ smoke-slow 对账）
```

另重跑 TC-M7-E2E 与 TC-M7-COMPAT 全量确认。全部绿了才算 M7 达成（§11 出口标准）。

## 跨阶段集成契约（冻结，擅改即回滚重走）

- agent 文件 header `header_version: 1` 字段集（§2.1）
- `cache-stats/<sessionId>.json` 的 `ver: 1` 结构（§2.3）
- debug/用户态端点响应结构（§2.5）
- `done`/transport/`listSessions` 零变化（D11/§0.3-9）
