# Phase5 交接提示词（新 session 粘贴即用）

> 由 2026-09-11 长 session 交接。先读本文件，再读文末三份约束，最后开工。

## 一句话状态

Agent Skill 化重构（长程 B0-B4 + 引导式 C0-C5）已做完并端到端验证三轮全绿，
C6 开关退役做完前半（藏 `guided_learning` 开关），录制已冻结推迟。
现在干 **Phase5 收缩：BASE 瘦身 + token 对比**。分支 `dev` 已 push 到 `ebcc20c`，
工作树干净。

## 环境铁律（违反必翻车）

- Node **v20.19.1**（`nvm use 20.19.1`），npm 10.x。错版本会导致测试行为与打包不一致。
- 后端测试 workdir 固定 `packages/backend`：`node --import tsx --test <文件>`
- 全量：`node scripts/test.mjs smoke`（项目根，约 3 分钟，纯 mock 不花钱）
- 新测试文件必须登记 `scripts/smoke.manifest.json`，否则 smoke 漏跑
- 提交流程：commit → `git fetch origin && git rebase origin/dev`（无变动则跳过 smoke/amend）
  → 有代码改动则 smoke 全绿 → `git commit --amend` 加 `[测试:smoke:passed]` → push
- Edit 工具：模板字面量里的反引号必须写成 `\``，中文双引号只能在单引号/模板字符串里用；
  含 `$` 的 edit 后必须跑 build 验证；禁止用脚本批量改文件（Windows 行尾陷阱，用 Edit）
- 真机测试配置在 `packages/backend/src/test-cases/test-config.json`（gitignored，有 Key 别外泄）

## Phase5 任务定义

1. **BASE 瘦身**：`packages/backend/src/agents/context-prompts.ts` 的 `BASE_SYSTEM_PROMPT`
   （约 358 行）把工具使用说明下沉到各工具 `description`，system 只留策略级指导。
   对照：`packages/backend/src/agents/tools/*.ts` 各 `make*Tools` 的 description。
2. **token 对比留档**：run1 系统提示词改前改后字符数/token 估算（÷3.5），目标普通聊天零负担
   （非学习请求不携带 Learning/Batch 工具定义——C3 已删 plans 块约 360 字符做参照）。
3. **行为零变化**：mock 全绿 + `guided-learning-hash` 重基线（改 BASE 必碎一次，文件中按日期注释更新，
   参考文件内 2026-09-11 三条先例）+ 9 条 skill 探针重跑（BASE 变了，run1 系统变了，必须重跑；
   C-S2R 不用重跑，它只拼 manifest，与 BASE 无关）。
4. 不许动：manifest 措辞（动了要重跑 C-S2R 24 条，贵）、冻结的录制策略（重录在最后，不在本阶段）。

## 禁区与已知坑

- `85-learn-plan-prebuild` 只许 force-real（plan id 服务端生成不可回放；
  `src/test-real/85-learn-plan-prebuild-real.test.ts` 有 skip 守卫 + `recorded-responses.json`
  若出现必须删除）。mass 重录时它会自动跳过。
- `list_learning_plans` 的 display 必须带 plan id 全串（模型只读 display，C6-85 教训）。
- 回填/HTML 落盘是 fire-and-forget：真机断言必须轮询收敛（L4、`85` 内有现成写法，照抄）。
- V1/V4b/39 有采样抖动史（详见 `plan/tmp/2026-09-09-validation-loop-log.md` Loop1-3），
  单轮红先按 FLAKE 协议重跑一次，不直接定罪。
- `plan/tmp/loop*/*.log` 已 gitignore（MB 级原始日志本地留存）；结论才进 validation-loop-log.md。
- 真机 429/503 雪崩时整轮作废（`cancel-5.log`先例），不要修代码。

## 干完 Phase5 后的队列（按顺序，别跳）

1. Phase6 平台化：删 `batchMode` 早返 + `guidedLearning` 整组装配（mock+smoke，不烧钱）
2. P0-b 步数耗尽降级派发 + P1 写拒绝日志（mock 可测，不烧钱；P0-a 已做，见 `plan/bug追踪/bug-长程任务planner步数耗尽.md`）
3. §4.6 真删除归属要用户拍板（塞 Phase6 / 另立项 / 不做）
4. 终轮 Loop：先建 L1/L2/L4-agent 真机 harness（见 `plan/tmp/2026-09-11-final-loop-plan.md`），
   再 R1→R6 全量真机（每轮约半小时+全量 token，贵）
5. 最终全量重录 + only-cached 验证 + push（提示词冻结后只做这一次）

## 必读文件（按顺序）

1. `plan/Agent核心流程重构/总体方案-v1.md`（目标与六阶段）
2. `plan/tmp/2026-09-10-guided-skill-design.md`（C 系列设计 + 附录 A 逐字稿 + §5 确认清单状态）
3. `plan/tmp/2026-09-11-final-loop-plan.md`（终轮 Loop 计划）
4. `plan/tmp/2026-09-09-validation-loop-log.md`（全部取证与坑位，Loop1-3）
5. `plan/Agent核心流程重构/C-S1-实验报告-双Skill共存.md`、
   `C-S2-实验报告-学习选路集.md`、`C-S2R-实验报告-口语不激活.md`、
   `C-S3-实验报告-prebuild收敛.md`
