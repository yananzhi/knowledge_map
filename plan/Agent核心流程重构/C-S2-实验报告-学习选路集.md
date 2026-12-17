# C-S2 实验报告：学习选路集 20/20 通过

> 日期：2026-09-10 ｜ 对应 `plan/tmp/2026-09-10-guided-skill-design.md` §1 C-S2 ｜ 方法：真 LLM（muse-spark，经 opencode 中转）
> 原型脚本 `packages/backend/cs2-routing-probe.experiment.ts` + 结果 `cs2-results.jsonl`（一次性，已删除，本报告为唯一留存）

## 1. 结论：C0 措辞一次即准，C1/C2 可以开工

20/20，零重试、零 error。被测的是 C0 落地的真实措辞（`LEARNING_SKILL` manifest + `BATCH_SKILL` manifest，真 `registry.buildManifestSection()`），
条件 = run1 真实形状（中性系统句 + 双 manifest + 仅 `activate_skill` 工具，`stopWhen: 3 步`，`maxOutputTokens: 4096`）。

## 2. 构成与结果

- 系统学习 ×5（系统学/从零学/规划路径/制定计划/初二安排）→ learning 5/5
- 续学 ×4（继续学/接着计划/上回一半/计划到哪了）→ learning 4/4
- 不激活 ×8（闲聊/单事实/单题/**线段直线小目标**/面积公式/单节点/改色/情绪）→ 8/8 零激活
- 取消意图 ×3（停下/取消后台/别建了）→ batch 3/3

耗时：20 连调约 12 分钟（含 20s 间隔），无 429。

## 3. 附带发现（给 C3 的输入）

1. **续学 4/4 居然不需要 plans_summary 上下文**：探针系统里没有注入任何“当前学习计划”，模型仅凭措辞（“继续”“上次”“计划”）就稳定选 learning。
   推论：`plans_summary` 常驻前 5 vs 完全懒加载，**选路准确率可能不敏感**，决策点回到 token 开销与续学对接质量（有摘要时 LLM 能否直接报进度）——C3 做决定时优先称 token，不必为选路保留常驻。
2. **规模门槛一次即中**：“给我讲一下线段和直线”不激活，“系统学习三角函数”激活——用户要的两路触发（显式直用 + 自动探测三条件）在选路层已有区分度。
3. **取消意图无退化**：BATCH manifest 加取消句后，3/3 进 batch；且学习类样本无一误入 batch（双向干净）。
4. 全程 `got` 与 `expect` 严格相等，无 B3a 式的“可接受替代路由”——本次 20 条无模糊带争议。

## 4. 探针状态更新

- [x] C-S1 通过（双 Skill 共存）
- [x] C-S2 通过（本报告，20/20 ≥ 17）
- [x] C-S4 通过（shared 补分支零 hash 影响，已合入 `9083a12`）
- [ ] C-S3（prebuild 收敛原型）：C4 开工前跑
