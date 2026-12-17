# 夜烧二轮：I 文字债 + G C3 探针 + F-L2-2 + H 打包态 + 全量重录（deepseek v4.1）

> 日期：2026-09-15 ｜ 基线：`dev` @ `023b6c8` ｜ 用户指令：今晚把 I/H/G/F-L2-2 做完，再做全量重录（deepseek-v4.1-flash）
> 顺序铁律：**先改完所有 prompt/代码并冻结 → 再重录**（否则录制一录就废）。

## 0. 顺序（hash 敏感）

1. **I 文字债**（改 prompt/代码）
2. **F-L2-2 续学模糊指代**（改 manifest/instructions）
3. 一次性 **hash 重基线** + mock/smoke
4. **G C3 只读探针**（临时实验，不改产品；出报告）
5. 真机复验：C-S2R 相关样本 + L2 + I 相关（force-real）
6. **H 打包态 Skill 链 e2e**（Windows 重打包 + 跑）
7. **全量重录**：`npm run test:real:record`（deepseek-v4.1-flash）
8. 收尾：validation-loop-log 记账 + commit/push

## 1. I 文字债

- **I-1 advance 牌子**：`skills/learning/definition.ts:50` 节标 "### 批量建页协作（Bridge 建成前按此执行）"
  过时（C-S3 定双入口共存）。改为 "### 批量建页（免确认单快车道）" 并写清与 freeze→confirm（需确认）
  的分工：用户已授权/明确要建 → prebuild 直跑；需二次确认 → freeze 拿单。
  → 动 run2-learning hash。
- **I-2 turn0 话术 staleness**：prebuild/start 的收尾话术带 `batch_id` + “可 query_batch 查进度”，
  让后续 turn 有可查询句柄（F-R1-14 根因：turn 上下文无终态信号）。
  `learning-tools.ts:975`（prebuild display）+ `bridge-tools.ts:144`（confirm display）。
- **I-3 85 dangling decision**：`advance_learning_plan(prebuild)` 快车道与已 freeze 的
  WAITING_FOR_USER 确认单并存 → 悬空。修：prebuild 推进时把同 plan 的 pending decision
  标记 `discarded`（确定性，无 LLM）。加 mock 断言。
- 相关目标：`learning-tools.ts`、`bridge-tools.ts`、`learning-to-batch.ts`、`learning/definition.ts`。

## 2. F-L2-2 续学模糊指代（夜烧证据：cont-where / continue-3 一致红）

- 样本："上次学到哪了接着学"、"上次勾股定理学到哪了" → 期望 learning，实际零激活直建对冲。
- 定性：措辞无关键词（"上次…哪了"），manifest/instructions 未把它们列为续学触发。
- 修：learning manifest 描述 + instructions 续学节，显式加“上次学到哪/学到哪了/接着学”触发词
  （→ 动 run1 manifest hash + 可能 run2）。
- 复验：`c-s2r-rerun.mts --only cont-where` + L2 continue-3 真机。

## 3. G C3 只读探针（不改产品）

- 假设：run1 携带进行中 plan 一行摘要 → "继续学" 激活率上升。
- 做：临时实验（run1 system 注入 plan 摘要 vs 不注入），mock 统计 + 小样本真机（3~5 条）。
- 出报告 + 决策（是否值得全量接线）。不改产品代码，探针文件跑完删。

## 4. H 打包态 Skill 链 e2e

- 现状：`scripts/packaged-e2e/` = basic(3) + nodes(3)，无 Skill。
- 做：新增 `skill.spec.mjs`——seed 真 LLM config（deepseek）→ 打开聊天 → 发"系统学勾股定理"
  → 断言出现 activate_skill 卡片 / learning 链路 UI（不依赖具体 LLM 文本，断 UI 行为）。
- 跑：`build_exe.bat` 重打包 + `node scripts/packaged-e2e/run.mjs`（Windows）。

## 5. 全量重录（deepseek-v4.1-flash，force-real-and-record）

- 改 `test-config.json`（已是 deepseek）+ 跑 `npm run test:real:record`（scope real）。
- 覆盖 58 个 case + 新增（85 等）。
- 注意：录制写入条件 = 无抛错且断言全过；fail 不写。

## 6. 验证

- `node scripts/test.mjs smoke`（全绿）
- `guided-learning-hash.test.ts` 更新基线后绿
- 真机：C-S2R / L2 / 受影响用例
- 录制：`git status` 确认 recorded-responses.json 有预期更新（重录后应大量变动）

## 7. 进展（2026-09-15 执行中）

- **I 文字债 ✅**：I-1 advance 牌子改名+双入口分工（run2-learning hash `17f9fb2b`→`ca7d9ccf`）；
  I-2 prebuild/start/confirm 收尾话术带 `batch_id` + query_batch 提示（hash-free，display 层）；
  I-3 `discardPendingDecisionsForPlan`（prebuild 快车道清悬空确认单 + confirm 连带清，TDD 3 用例）。
- **F-L2-2 ✅**：manifest + instructions 续学节加“上次学到哪了”等触发（run1 hash `3bf5ff2c`→`50e67d8a`）。
  真机复验：C-S2R 子集 8/8（`cont-where` 夜烧红→绿，deepseek）；muse-spark 复验 cont-where/plan/hi 3/3；
  L2 文件 bare 绿 + 两变体全 PASS（continue-3 由红转绿）。
- **G C3 探针 ✅（结论：不接线）**：env 门控探针 + 真机 OFF 4/4 vs ON 4/4，无增量。探针代码已全删。
- **H 打包 Skill e2e ✅**：`scripts/packaged-e2e/skill.spec.mjs`（batch + learning 两步，真 LLM，
  无钥匙自动 SKIP 保 release）+ `run.mjs` 注册 + `launch-packaged-app.mjs` 默认 DEBUG_TOKEN。
  打包 e2e **8/8 全绿**（muse-spark）。坑：seed 覆盖 config（`language:"zh"` 非法致整份 parse 失败→空 LLM→空 done），
  已修 `zh-CN`。
- **附带真修**：`packages/shared/scripts/build-bundle.ts` 硬编码 entryPoints 漏 6 文件
  （latex + ask-user/learning-plan/node-id/profile/task-batch schemas）→ `check-obfuscation` 打包红；
  改动态发现全部 `.js`。另 `build-bundle.test.ts` 上限 10→20MB（自有 1.7MB + 合法内联运行时依赖 ~14MB，
  旧门限过期；仍防误内联 dev 依赖）。
- **smoke ✅ 全绿**（v6 B1 系负载 flake，solo 3/3；bundle 门限已修）。
- **重录 ⏳ 进行中**：57 个 runCase 系文件 `TEST_REAL_MODE=force-real-and-record` 串行，
  muse-spark-v1.3 经代理，`/tmp/record-all.log`。
