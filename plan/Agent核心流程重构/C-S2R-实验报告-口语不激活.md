# C-S2R 实验报告：学习选路集 23/24 通过（含口语不激活样本）

> 日期：2026-09-11 ｜ 对应 Loop2 Class A 决策（小目标直建）｜ 方法：真 LLM（muse-spark，新 Key）
> 原型脚本 `packages/backend/cs2r-routing-probe.experiment.ts` + 结果 `cs2r-results.jsonl`（一次性，已删除，本报告为唯一留存）

## 1. 结论：manifest 口语不激活句生效，阈值通过

23/24（阈值 ≥20）。被测为 C0 定义 + Class A 新增句（“我想学X”“教我X”一句话口语不激活）
后的真实措辞，真 `registry.buildManifestSection()`，run1 真实形状。

## 2. 构成与结果

- 系统学习 ×5 → learning 5/5；续学 ×4 → learning 4/4；取消 ×3 → batch 3/3（无退化）
- 不激活 ×12：闲聊/单题/单页/改色/情绪/线段直线 8/8 + 口语新增 3/4：
  - “我想学分数”→null ✅｜“我想学英语时态”→null ✅｜“教我写作文”→null ✅
  - “我想学几何”→learning ❌（唯一 miss）

## 3. neg-10 判定：可接受的替代路由（沿 B3a 19/20 先例，不改措辞）

“几何”是学科分支级目标（多概念、有前置、交叉），恰好落在规模门槛“成体系”一侧；
learning-first 再单页是合法组合顺序。为这一条改 manifest 属于过拟合，不做。
注：05 用例（legacy 路径直建 math-geometry）在 solo 重跑中通过——两条路径允许此差异，
以 C-S2R（生产 Skill 路径）为准；若 05 后续持续飘，再收敛。

## 4. 附带：探针进程中途死亡一次（8/24 后无进程），断点续跑恢复——后续长探针默认断点续跑。
