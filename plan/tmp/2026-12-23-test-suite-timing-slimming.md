# 测试套件全量计时与精简计划

- 日期：2026-12-23
- 状态：已执行（详见 `plan/tmp/2026-12-23-test-suite-timing/REPORT.md`）
- 结果摘要：Smoke 572.5s → **37.5–38.8s**（目标 <60s）；Pre-Commit >13min → **241.4s**（目标 <5min）；
  新增 **Full Test**（`full`）承载 96 backend / 29 frontend Full-only 长用例 + 真 Chromium + E2E + real LLM；
  未删除任何用例。Backend Full-only 实测 1039.1s（其中 3 个文件因当前工作树在途 WIP 单跑也失败）。
- 目标：对**所有测试套件**做一次真实耗时统计，找出耗时大头，逐个审视「是否必要 / 能否改写得更简洁更快」，在不丢覆盖的前提下压缩全量验证时间。

---

## 1. 测试套件全景（现状盘点）

### 1.1 单包 / 基础套件

| 套件 | 入口 | 位置 | 规模（2026-12-23 实测发现） | 依赖 | 历史耗时（待重测） |
|---|---|---|---|---|---|
| shared | `cd packages/shared && npm test` / `test.mjs shared` | `packages/shared/src` | 19 个 `*.test.ts` | 无 | ~0.5s |
| backend mock | `test.mjs backend` / `run-tests.ts --scope mock` | `packages/backend/src/{agents,routes,services,test-cases}` + 根级 | 533 个 `*.test.ts`（已排除 `test-real`） | Node v20.19.1 | AGENTS 记录 pre-commit 全量 ~9min |
| backend:cases | `test.mjs backend:cases` | `packages/backend/src/test-cases` | mock 子集（用例框架） | 同上 | 含在 mock 中 |
| backend:manifest | `test.mjs backend:manifest` | `smoke.manifest.json` backend 列表 | 231 个文件 | 同上 | 含在 smoke 中 |
| backend:slow | `test.mjs backend:slow` | mock 全量 − manifest | ~302 个文件 | 同上 | 待测 |
| backend:browser | `test.mjs backend:browser` / `browser` | `run-tests.ts` 内 `BROWSER_TEST_FILES` | 14 个真 Chromium 文件（串行） | `vendor/ms-playwright` | 文档记录 ~8min |
| frontend 组件 | `test.mjs frontend` | `packages/frontend/src` | 213 个 `*.test.{ts,tsx}`（vitest jsdom，forks=1） | jsdom | 待测 |
| frontend:manifest | `test.mjs frontend:manifest` | manifest frontend 列表 | 45 个文件 | 同上 | 含在 smoke 中 |
| frontend:slow | `test.mjs frontend:slow` | 组件全量 − manifest | 168 个文件 | 同上 | 待测 |
| electron | `test.mjs electron` | `packages/electron/src` | 5 个 `*.test.ts` | 无 | ~0.5s |
| audit | `test.mjs audit` | `scripts/check-node-modules-consistency.mjs` | 1 个一致性检查脚本 | 无 | 秒级 |
| scripts | `test.mjs scripts` | `scripts/**/*.test.mjs` | 7 个 test-harness 守卫测试 | 无 | 秒级 |

### 1.2 真 LLM / 录制套件（backend test-real）

| 项 | 说明 |
|---|---|
| 位置 | `packages/backend/src/test-real/` |
| 规模 | 120 个 `*.test.ts`（其中 117 个 `*-real.test.ts`） |
| 模式 | `mixed-cache-test`（默认）/ `only-cached` / `refresh` / `force-real` / `force-real-and-record` |
| scope 分流 | `real`（全部）、`real:replay`（走 `runRealCase` 录制框架）、`real:live`（直连真机，单文件可达 20min~2h） |
| 标签子集 | `run-tagged.ts smoke`（86 个）/ `slow`（31 个）/ `all`，标签在 `test-real/test-tags.json` |
| 命令 | `test.mjs backend:real[:record|:force|:refresh]`、`backend:all`、`npm run test:e2e_smoke|test:e2e_slow|test:e2e_all` |
| 依赖 | `test-config.json` 的 `real_llm` 或 `.env`（本地两者都存在）；live 会真实消耗 token |

### 1.3 E2E / 终端 / 打包 / 专项

| 套件 | 入口 | 位置 | 规模 | 备注 |
|---|---|---|---|---|
| 前端 E2E（默认） | `test.mjs e2e` → `npm run test:e2e` | `packages/frontend/e2e/*.spec.ts` | 37 个 spec，默认 config 跑 35 个（忽略 `multi-map-e09-perf` 和 `note-editor`） | `workers: 1`、`retries: 1`、单测 60s；config 注释记录 ~50-60min。`physics-deep-teaching.spec.ts` 在默认集合内但无 `PHYSICS_E2E_DATA_DIR` 时 skip |
| 前端 E2E：note-editor | `test.mjs e2e` 内的 `e2e:note-editor` | `e2e/note-editor.spec.ts` + `e2e/note-editor-playwright.config.ts` | 1 spec（独立 Vite fixture 服务） | 自带 dev server，单测 30s |
| physics E2E（专用隔离） | `playwright.physics.config.ts`（手动跑，需设 `PHYSICS_E2E_DATA_DIR`） | `e2e/physics-deep-teaching.spec.ts` | 1 spec（真后端+真模型，单测 20min 上限） | 不在 `test.mjs` 单独目标 |
| perf E2E（手动） | `node scripts/perf-multi-map.mjs` / `perf.config.ts` | `e2e/multi-map-e09-perf.spec.ts` | 1 spec（分钟级） | 不进任何门禁 |
| packaged-e2e | `node scripts/packaged-e2e/run.mjs [--build]` | `scripts/packaged-e2e/` | 3 个 spec 模块（basic/nodes/skill），驱动真实 `KnowledgeWorld.exe`（CDP） | Windows only；`--build` 会先跑 `build_exe.bat` 清空重打 |
| long-task-e2e | `node scripts/long-task-e2e/runner.mjs`（手动） | `scripts/long-task-e2e/cases/` | 25 个 case JSON | 长任务真机评估，非门禁 |
| 半自动 interactive | `node packages/frontend/src/interactive/r8-render-perf.mjs` | `packages/frontend/src/interactive` | 1 个脚本 | 需人判断，明确不进 CI |
| 手动基准/实验脚本 | `scripts/{perf-multi-map,m6-baseline,concurrency-perf-compare,llm-timing-test,prompt-perf-test,test-multi-map,e2e-chat-image}.mjs` | `scripts/` | — | 非测试门禁，计时盘点只做登记，不纳入精简目标（除非用户要求） |

### 1.4 组合门禁套件（由 `scripts/test.mjs` 编排）

| 目标 | 组成 | 现状耗时（参考） |
|---|---|---|
| `smoke` | browser:preflight + shared + backend:manifest(并发2) + frontend:manifest + electron + audit + scripts | 脚本注释写 ≤60s；AGENTS 实测 ~3min（需重测） |
| `smoke-slow` | preflight + backend:slow + frontend:slow | 待测 |
| `pre-commit` | preflight + shared + backend(mock) + frontend(all) + electron + audit + scripts = Smoke ∪ Smoke Slow | AGENTS 实测 ~9min（需重测） |
| `all` | smoke + backend:real（mixed-cache-test） | 待测 |
| `browser` | preflight + backend:browser(串行) | 待测（历史 ~8min） |
| `e2e` | e2e（自动启停后端）+ e2e:note-editor | 待测（历史 ~50-60min+） |
| `release` | preflight + shared + backend(mock) + frontend(all) + electron + audit + scripts + e2e + e2e:note-editor + packaged-e2e（含重打包） | 待测（历史 ~8-10min 是旧注释，与 e2e 记录矛盾，必须重测） |

> 过期数据说明：`plan/tmp/2026-08-25-flaky-cleanup-and-smoke-under-60s/artifacts/timing.csv` 只有 232 行，测的是当时的旧文件集；现在 backend mock 已 533 文件、frontend 已 213 文件，需重新采集。`docs/测试分类与运行指南.md` 的规模/耗时数字也已过期。

---

## 2. 执行计划

### Phase 0：环境固化与可复现口径（先做，约 10 分钟）

1. 确认运行环境：Node **v20.19.1**、`vendor/ms-playwright` 存在、工作树无关改动隔离（当前 `git status` 有一批在途修改，不动它们）。
2. 固定测量口径：
   - 机器空闲、不并发跑其它任务；记录 git commit hash、CPU、时间。
   - 套件级用 **wall-clock**（`scripts/test.mjs <target>` 汇总表 + 完整日志落 `plan/tmp/2026-12-23-test-suite-timing/artifacts/`）。
   - 文件级：每个文件单独 spawn 计时（不并发），**3 轮取中位数**；超长文件（>60s）1-2 轮；保留每轮原始值以识别抖动。
   - 用例级：对 Top 20 文件再用 vitest JSON reporter / TAP 输出拆分到单个 test/describe。
   - 所有测试进程设 `CODEBUDDY_SAFE_DELETE_ENABLED=0`（AGENTS 要求）。
3. 不改任何测试代码，先拿基线。

### Phase 1：全量基线采集（只读，产出数据）

新写 `scripts/measure-test-suites.mjs`（或扩展 `measure-test-times.mjs`，不再写死 8 月目录），输出 JSON + Markdown 表：

- **套件级**：跑 `shared` / `backend` / `backend:manifest` / `backend:slow` / `backend:browser` / `frontend` / `frontend:manifest` / `frontend:slow` / `electron` / `audit` / `scripts` / `smoke` / `smoke-slow` / `pre-commit` / `e2e`（含 note-editor）。
- **重套件策略**：
  - `e2e` 默认套件历史 ~1h：先按 spec 文件逐个计时（Playwright `--reporter=json`），不重复整跑；只有需要确认总时长时整跑一次并保存 `data/logs`。
  - `backend:browser` 14 个文件逐个计时（本身串行）。
  - `backend:real`：默认只做**零成本回放**口径（`only-cached` 或 `mixed-cache-test` 对已有录制回放，对无录制项只记录"需真机"不实跑）；`real:live` / `force-real` / `record` 单列"未测（需真机授权）"清单，不擅自烧 token。tagged smoke/slow 的成员数与历史耗时从录制/trace 中提取参考。
  - `packaged-e2e`：先不重建，测现有产物运行耗时；`--build` 的重打包耗时单列为 release 固定成本。
  - `long-task-e2e` / `physics E2E` / `interactive`：登记为手动/非门禁，不在基线强跑（需真机+长时）。
- **对每个文件记录**：路径、所属套件（mock/manifest/slow/real/browser/e2e）、轮次耗时、中位数、是否在 smoke manifest、用例数（从 TAP/JSON 取）。
- 产出排序表：按**单文件耗时**和**累计耗时贡献（降序累加，标出覆盖 80% 总量的文件）**。

### Phase 2：大头清单与逐项审视（先给结论，后动手）

1. 输出 Top N（建议 N=30 或累计 80% 截止）候选表，每项标注：
   - 为什么慢（真实等待/轮询 sleep、真 Chromium、真 LLM、大 fixture、大量重复断言、进程启动成本、串行约束）；
   - 覆盖了什么行为、是否与别的用例重复、是否在 smoke 圈内；
   - 处置建议：**保留但提速** / **合并或精简用例** / **改写为更快等价测试** / **移出冒烟圈（降级）** / **删除（仅当覆盖已被替代且用户确认）** / **维持不动并说明理由**。
2. 审视规则（不拍脑袋）：
   - 每个候选必须读测试源码 + 被它覆盖的生产代码，列出它守的断言点；
   - 删/合并的前提是「同等行为在别处仍被断言」或「该断言无风险价值」，逐条写证据；
   - 不降低断言强度（不把精确断言改模糊、不为了绿而放宽 timeout、不静默加 skip）。
3. 把候选清单与建议提交给用户确认（尤其是删除/降级类），再进入改动阶段。

### Phase 3：实施精简（按确认后的清单）

常见提速手段（按优先级）：

1. **消除真实等待**：`setTimeout` 轮询/固定 sleep 改为可注入假时钟、缩短轮询间隔、直接驱动状态机；保留超时保护。
2. **mock / 回放替代真实执行**：对只验证流程编排的用例用 mock LLM / 假 fetch；只有必须验真实行为的保留真机（并确保在 real 套件里而非 smoke 里）。
3. **缩小 fixture**：大 HTML/长对话/大图数据裁剪到触发断言所需的最小尺寸。
4. **合并重复 setup / 减少用例粒度碎片**：同一文件内重复建图/起服务改为共享 before 钩子（注意隔离，不能互相污染）。
5. **重复覆盖合并**：多个几乎相同的 `cross-func-*` / `*-review.test.ts` 只在差异断言上保留，公共部分合并。
6. **重型浏览器用例**：检查是否能用 jsdom 覆盖的断言被塞进了真 Chromium 文件；capture 类保留最小页面尺寸/最少截图；仍保留的必要用例维持独立串行。
7. **门禁分层**：把低频/超长但仍有价值的用例移出 smoke（进 slow 或手动），保证 smoke 反馈时间；Pre-Commit 全量时长按实测再议。
8. **仅测试改动**：若发现生产代码需要可测性改造（如可注入定时器），按 TDD 先加失败测试再改，最小改动。

改动纪律：

- 只改测试文件与测试辅助/清单/脚本；不动无关生产代码。
- 先单文件验证：改动前后各跑该文件 3 轮（绿 + 中位数对比）；再跑所属套件。
- 保持测试总数/断言覆盖说明：每个被合并/删除的用例在报告里留「原覆盖点 → 新归属」映射。
- 若调整 smoke 成员：同步 `scripts/smoke.manifest.json`，并确认 `scripts` 守卫测试与 manifest 校验通过。

### Phase 4：复测与收尾

1. 用同一套测量脚本重跑 Phase 1 的全部套件口径，产出**前后对比表**（套件级 + Top 文件）。
2. 跑门禁回归：`node scripts/test.mjs smoke`、`node scripts/test.mjs pre-commit`（+ 受影响的 `backend:browser`、`e2e` 子集）；全部通过且计时符合预期。
3. 更新 `docs/测试分类与运行指南.md` 的规模/耗时/套件表（当前内容严重过期）。
4. 产出最终报告：总耗时变化、删/改清单及覆盖等价性说明、剩余大头与建议（含未测的真实 LLM 套件说明）。
5. 不自行 commit/push；改动交由用户审阅后按 AGENTS 提交流程处理。

---

## 3. 需要用户确认的点

1. **真机 LLM 套件是否纳入实测**：默认为「只测回放/已有录制，live 不实跑」；若允许烧 token 跑 `real:live` / `force-real` / `record`，需要明确范围和预算。
2. **e2e 整跑一次**（~1h）是否允许；或接受「逐 spec 计时 + 复用历史整跑记录」的口径。
3. **是否允许删除/降级用例**：我的默认做法是「先出建议清单，经你确认后再删/降级」；纯粹改写提速不需要问的直接做。
4. **精简目标**：是只求总时长下降，还是有目标预算（如 smoke ≤60s、pre-commit ≤5min）？有预算会直接影响门禁分层方案。
