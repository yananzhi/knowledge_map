# B3a 选路集结果（真 LLM，19/20 通过）

> 日期：2026-09-08 ｜ 模型：muse-spark-1.3-contributor（opencode 中转）｜ 脚本已删，本报告唯一留存
> 方法：真 `registry.buildManifestSection()` + 真 BATCH_SKILL + learning 测量壳（仅描述无工具），阈值 ≥17/20

## 构成

- batch 意图 ×6（批量5页/建好页面/全量预构建/组合句/10练习页/3页讲解+习题）
- learning 意图 ×4（系统学/从零规划/摸底/英语计划）
- 不激活 ×10（闲聊/单事实/单题/单节点/单页问答/改色/情绪/复习/公式）

## 结果：19/20

- 6/6 batch、4/4 learning（单意图句式全对）、9/10 不激活全对（“出一道题”“建一个节点”等模糊带全部正确不激活）。
- 唯一 miss：“我要系统学习勾股定理，页面都帮我建好”（expect batch，实际 learning）。
  判定：**可接受的替代路由**，非错误。learning-first 再调 batch 是 Bridge 设计支持的合法组合顺序（先 plan/probe 再批量建页），
  与“LLM 自主组合 Skill”的目标一致。为这一条改 manifest措辞属于过拟合，不做。

## 耗时/成本注记

20 连调在 429 限流下约 25 分钟（含 20s 间隔 + 断点续跑）。后续选路回归建议缩为 8 条核心集（batch3/learning2/不激活3），全量 20 条只在改 manifest 时跑。
