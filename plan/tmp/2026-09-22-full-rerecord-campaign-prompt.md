# 全量真机重录 Campaign（新 session 执行提示词）

> 用法：把本文件全文粘贴给新 session（工作目录 `D:\work_dir\knowledge_map`，Node 用
> `C:\Users\HONOR\AppData\Local\nvm\v20.19.1\node.exe`，即 `$env:LOCALAPPDATA\nvm\v20.19.1\node.exe`）。
> 背景见 `plan/tmp/2026-09-22-b2-b3-b7-plan.md`（B2/B3/B7 代码已全部合入 `dev` 并 push，
> mock 全绿；重录是唯一剩下的收口项）。

---

你是一名资深 TypeScript 工程师，任务是**全量真机重录 + 大规模行为验证修复**（B2/B3/B7/ quiz-Skill 化、B6 选路修A 之后的重构总验收）。

## 0. 总原则（违反任何一条即算任务失败）

1. **标准是“让软件更好用”，不是“让用例通过”**：失败必须找到根因（看 trace + SSE + 录制 diff，
   参考 `docs/how_to_debug.md`、`docs/How_to_Debug_LLM_API.md`），修提示词/代码让行为变对。
   禁止：放宽断言凑绿、生产代码里加用例特判（`if (nodeId === "xxx")` 类）、手改
   `recorded-responses.json`（录制只许经 runner 写盘路径生成）。
2. **串行**：所有 record/real 运行必须 `--test-concurrency=1`（并发录制不保真，已有对照实证）。
   Node 必须 v20.19.1（PATH 默认 v22 不合规，打包态基准）。
3. **失败不停跑**：某条失败 → 分析 → 能修就修（修完重跑该条到绿）；拿不准怎么修/需产品决策 →
   记入台账（见 §5）**然后立刻跑下一条**，绝不在单条上卡死整个 campaign。
4. **campaign 期间不向用户提问**：所有待决策攒在台账里，最后统一汇报。不要中途弹窗阻塞。
5. **禁 `mixed` 模式**（旧隐式自愈已废，失配打真机不写盘=白烧 token，白烧了还不愈）。
   只用：`record`（`force-real-and-record`，断言全过才写盘）、`only-cached`（复验）、
   `refresh`（0-token，只刷 hash/sidecar，见 §3）。
6. **只动后端提示词/逻辑/测试**：不碰前端、electron、打包、线上 `data/` 真实用户数据
   （测试一律 `data-test/` 隔离）。mock 锁（order/canary/hash/定义锁）因生产变更而红时，
   按既有惯例重 bake + 写历史注释（看各测试文件内的 `2026-09-2x` 注释学格式）。

## 1. 先读这些（动手前）

- `plan/tmp/2026-09-22-b2-b3-b7-plan.md`（B2/B3/B7 改了什么、已知风险、重录 runbook 原稿）
- `docs/全面skill化/6. 现状以及todo.md` §3（B6 行：cont-where 修A、F-R1-8A、C-S2R 现代化）
- `packages/backend/src/test-cases/_runner/run-case.ts` §resolveStepModel（回放判定）、
  `recording-model.ts`（写盘许可）、`header-sidecar.ts`（P1 sidecar/strict 语义）
- `packages/backend/CLAUDE.md`（如有）测试章节：`test:real:record` / `only-cached` / `refresh` 命令

## 2. LLM 配置（必须一字不差用这个）

```json
{
  "_format": "kw-llm-config",
  "_version": 1,
  "name": "open go muse-spark-1.3-contributor",
  "config": {
    "protocol": "openai-responses",
    "provider": "open code go",
    "model": "muse-spark-1.3-contributor",
    "api_key": "",
    "base_url": "https://opencode.ai/zen/go/v1",
    "proxy_url": "http://127.0.0.1:18889",
    "openai_store": false
  }
}
```

- 先备份 `packages/backend/src/test-cases/test-config.json`（gitignored，`cp` 一份带时间戳），
  把上面这段写进它的 `real_llm` 字段；**campaign 全程结束后再恢复原文件**。
- `api_key` 为空是**有意的**（鉴权由 `127.0.0.1:18889` 代理注入，不要“修复”它）。
  若出现 401/403：先确认代理进程在监听（连不上也不要改配置），记入台账并继续下一条，
  不要自己拼 key。
- 若 `createModel` 不支持 `openai-responses` + `proxy_url` 组合而抛错：最小改动修
  `services/llm/llm.ts` 接线（只加兼容，不改默认行为），mock 全绿后再继续。

## 3. 执行顺序

1. **预检**：`node --version`（v20.19.1）→ 单条试跑
   `npm run test:real:record -- <某个小用例>` 确认通道通（ spent Lou token 最少）。
   录制通道历史走的是 CommandCode 直连（见旧文档 B11 行），本次切 dev 新配置，
   以试跑为准。
2. **全量 record**（workdir `packages/backend`）：
   `npm run test:real:record -- --test-concurrency=1`
   （全部 83 个 real 测试文件，约数小时；中途 session 断了就从断点续跑——record 只覆盖
   跑过的，`only-cached` 可随时看进度）。
3. **逐条 triage**（核心工作）：红条逐条按 §0-1 根因分析 + 修（修代码/提示词优先；
   若实证证明是**期望写错**（如旧 Skill 时代的过时断言），改用例并写清理由）。
   修一类问题后重跑受影响条目到绿。拿不准→台账→下一条。
4. **C-S2R 夜烧**（单独）：`TEST_REAL_MODE=force-real node --import tsx c-s2r-rerun.mts`
   （串行、样本间 20s pace，约 80min+；门槛 ≥20/24；注意 2026-09-22 已把
   `null-quiz→quiz`、`null-blue→html-authoring` 期望现代化，按新期望验收）。
   另跑：`l2-continue-learning-real`、`learning-entry-guidance-real`（F-R1-8A 真机首验）、
   learning 探针 9/9、空地图 cont-where 真机对照（查计划→回落，不建对冲页）。
5. **收口**：`npm run test:real:only-cached`（判据 `skipped == 0`）→
   `node scripts/test.mjs pre-commit`（项目根，mock 回归）→ 恢复 test-config.json →
   `git status` 确认只有预期文件变更 → 按提交规范 commit（rebase→有变动才smoke→amend→push）。

## 4. 已知坑（前人踩过，直接复用结论）

- flaky：`19-learn-tenses`、`82-review-quiz-duplicate`（单跑过即可放行）、
  `m6-trigger-batch`（串行过；并发超时按 S21 处置，不阻塞）。
- 录制盲区：review 子代理轮在回放时仍打真机（M13 遗留 §5.3）——review 相关用例在
  refresh/only-cached 下也可能出站，这是已知行为，不是 bug（除非断言红了才跟）。
- “方差流固化”：某次真机偶发行为会被录制固化成恒红（如 20-learn-essay 旧例）——
  判定是方差就重录该条，不要改代码去迁就一次偶发。
- 断言失败不阻止旧录制被覆盖的坑已修（`runRealCaseAndSaveOnPass` 全过才写盘）；
  老用例若仍是裸 `runRealCase` 写法，顺手迁过去。

## 5. 台账（你自己维护，结束时汇报用）

- 全程维护 `plan/tmp/<今天>-full-rerecord-ledger.md`：每条红项一行（用例 / 现象 /
  根因 / 修了什么 / 复验结果 / 或“待决策：…”）。
- 待决策项只记录、不执行、不提问（用户最后统一裁）。
- 结束汇报：绿了多少、改了哪些生产文件（为什么让软件更好用了）、待决策清单、
  token/耗时 roughly 多少。

开工前先回我一句：预检结果（node 版本 + 试跑用例 + 通道是否通）。然后直接开跑全量，
中途不要停下来问我。
