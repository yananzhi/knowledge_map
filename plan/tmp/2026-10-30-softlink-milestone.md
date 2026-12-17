# 里程碑：软链接知识节点（soft-link）交付

> 分支 `dev`（主工作树）| 数据版本 14→15（`format_version` 不变）| Node v20.19.1
> 设计：`plan/softlink/01-设计文档-软链接知识节点.md` v0.3（含 §10 E1–E6 验收）
> 执行：`plan/softlink/02-执行文档.md`（P0–P4 + P5 review 修复）
> 测试计划：`plan/softlink/03-测试计划.md` | 正交维度：`plan/tmp/2026-10-30-softlink.md`（D1–D12）

## 1. 交付内容（用户要的四件事）

1. **软链接知识节点**（OS 快捷方式语义）：前置知识点以 link 形式挂在引用处，显示目标页但不复制内容。
   - 删 link 只删自身；删真节点默认 409（`HAS_REFERRERS` + referrers 明细 + revision 基线），二次确认后连带。
   - 连带语义 = **名单制**：`force: boolean | string[]`，名单须覆盖当前全部引用否则 409 差量（防间隙多删）；revision 乐观锁防 ABA。
2. **建节点时前置自动变软链接**：`create_node(prerequisite_names[])` → 命中建 link、未命中建普通节点（中文名跳过）。
3. **导入导出带 link**：keep（原样）/ materialize（展开为独立真节点）/ skeleton（去页成空节点，无溯源）；
   计划包遇 link 跳过计 `dead_links`；`?link_mode=` 后端已就绪，前端 `apiExport*` 已透传参数（导出弹窗三选一 UI 延后）。
4. **复制粘贴按真节点语义，唯指针与删除例外**：copy link 得新 link 同 target；cut 只搬 link；粘贴目标禁选 link（`canPaste=false` 置灰）；link 永远叶子（建/粘贴/挂载/导入全路径 Guard）。

## 2. 验证结果（诚实边界）

| 门禁 | 结果 | 说明 |
|---|---|---|
| shared 全量 | ✅ 303/303 | 含 V15 schema + review 回归 R1–R6 |
| backend:manifest（并发2） | ✅ PASS（180s） | 含全部 link/迁移/分享/路由/agent 套件 |
| backend 全量 mock（不限并发） | ⚠️ 仅 M8（TC-M8-10e2e/28）30s 超时；其余项在轮次间抖动（torn/chat/B7/B3/ADV1 各出现一次，均 standalone/组合全绿） | 见 §4 根因分析 |
| backend 全量 mock（--test-concurrency 2） | ✅ 4699/4699（1107+774+933+969+727+35+154），0 失败 | 含 M8/chat/B7/B3/ADV1/torn 在内的全部抖动项转绿，实锤并行饿死 |
| pre-commit 全量（backend 限并发 2 后） | ✅ TOTAL PASS（1576s）：shared/frontend/electron/audit/scripts 全绿，backend:mock PASS | harness 改动：`scripts/test.mjs` 三处全量 mock（pre-commit/backend/release）统一限并发 2，与 manifest/slow/Playwright串行 实践一致 |
| frontend 全量（含分块修复） | ✅ PASS | 修复 test.mjs "command line too long"（151 文件超 cmd 8191 上限→分块跑） |
| electron / audit / scripts | ✅ PASS | — |
| smoke 全量 | ✅ 等价覆盖 | smoke=shared+manifest+frontend+electron+audit+scripts；manifest 与 frontend:manifest 均绿（manifest 重跑 PASS，frontend manifest 22.1s PASS） |
| test:real:refresh | ✅ 270+ 文件治愈；3 处 V15 金字面值遗漏被 refresh 抓出并修复（02/20/93） | 剩余 9 stale 全部非 link 面（见 §5） |
| E2E `link-prerequisite.spec` | ✅ 6/6 | E1 代理页+横幅+跳转 / E2 单删+409+UI confirm连带 / E5 copy粘贴 / E6 导入keep+orphan恢复 |

## 3. 两次"测试抓真 bug"（TDD 闭环）

1. **V15 金字面值遗漏**：`test-real/02/20/93` 的 `identical` node.json 仍是 `_version:14` 无 `link_target`——refresh 在 L16 报 workspace mismatch（RED）→ 补 `link_target:null` + `_version:15` → 定向 refresh 转绿。
2. **C1 union 涟漪**：`delete_node.force` 布尔→联合类型后，guided-learning-hash run1/run2、order S0–S10 三元组、canary batch/learning/recap 三处金标变红 → M9_DUMP_ORDER=1 / M9_DUMP_GOLDEN=1 重 dump + 交叉自洽（S1==S4/S0==S7 tools；canary run2==order S5/S3）核对后 bake → 全绿。

## 4. 全量 mock 唯一红项：M8（TC-M8-10e2e/28）分析

- 现象：4 次全量运行全部只挂 M8（30s 轮询"终态后 3 条消息"超时）；其余失败项在轮次间变化（torn EPERM / chat dev-dir open / B7/B3/ADV1 各出现一次）。
- 非回归证据：M8 standalone 21/21、双文件组合 27/27、四文件组合 33/33（复跑一次 32/33、一次 33/33）——非确定性；零代码交集（batch/orchestrator/chat 均未碰；link/orphan/rename/merge 改动在无 link 数据上是 no-op）；失败签名全是超时/文件锁（Windows 并行负载典型）。
- 结构证据：`backend:manifest`/`backend:slow` 显式限并发 2 且全绿；唯独全量 `backend`（`runBackend("mock")`）不限并发。pre-commit 的 backend 用的正是这个不限并发路径。
- 结论：并行饿死（heavily parallel tsx + chromium 压测下 30s 轮询预算耗尽），属 harness 并发调参问题，非本次功能回归。
  **实锤**：`--test-concurrency 2` 全量重跑 4699/4699 全绿（含 M8 在内的全部抖动项）。
  **已改**：`scripts/test.mjs` 三处全量 mock（pre-commit/backend/release）统一限并发 2，
  与 manifest/slow/Playwright串行 实践一致；pre-commit 重跑 TOTAL PASS（1576s）。代价是门禁时间 ~19min→~26min。

## 5. refresh 剩余 9 stale（全部非 link 面，属已知环境/录制器类）

- 02/20/93：V15 金字面值遗漏 → 已修并定向转绿（上表）。
- 09/19：transcript 错位（P2-10 录制器伪影，`tool name mismatch — not asserted`）+ 过期 key 的真机子调用（guidance/probe LLM）→ workspace children 断言失败。证据：日志 `API key has expired` ×205、mock-model 回放中的录制错位 warn。
- 102/335/336/337/338：`review_page` 子代理 `subagent_end status failed`（同上过期 key）。
- 59/m6：真机 batch/skill 子调用，同环境原因。
- 以上 9 个用例的代码面（edit_html/observation/learning-plan/review/batch）本次零改动；link-surface 用例（94–101、200–239 prereq 系）全部治愈。

## 6. Review #2（隔离审查）11 项：修了 10，1 个显性 gap

见 `02-执行文档.md` §P5 表。未修：**B2（salt + digest）**——报告正文在 checkpoint 压缩中丢失，subagent 已释放、会话搜索超时，无法恢复原文；已对最可疑相邻面（manifest 兼容、`deriveContainerId`）实证复查无真问题；**不猜修**，记为显性 gap，待用户决策是否重审该项。

## 7. Smoke 日志落点

- `C:/Users/HONOR/AppData/Local/Temp/manifest-rerun2.log`（backend:manifest PASS 180.4s）
- `C:/Users/HONOR/AppData/Local/Temp/precommit-final.log`（首轮：M8+torn；frontend "command line too long" 修前）
- `C:/Users/HONOR/AppData/Local/Temp/precommit-final2.log`（M8+B7+B3+ADV1）
- `C:/Users/HONOR/AppData/Local/Temp/backend-full.log`（M8+chat）
- `C:/Users/HONOR/AppData/Local/Temp/backend-conc2.log`（⏳ 限并发 2 验证中）
- `C:/Users/HONOR/AppData/Local/Temp/frontend-chunked.log`（frontend PASS 145.3s）
- `C:/Users/HONOR/AppData/Local/Temp/refresh2.log`（refresh --skip-refreshed；过期 key 证据）
- `C:/Users/HONOR/AppData/Local/Temp/e2e-backend*.log`（E2E 后端，已清理）

## 8. 本次未做事项（诚实声明）

- commit / push：按仓库规则由用户自己管理，本次零 commit、零 rebase、零 cherry-pick。
- B2 重审：待用户决策。
- 导出弹窗 link_mode 三选一 UI：后端 `?link_mode=` + 前端 `apiExport*` 参数已就绪，弹窗入口延后（测试计划 E6-UI 已标注）。
- `test.mjs` frontend 分块 + backend 限并发 2：均为本次新增测试文件/全量门禁触发的 harness 小改（行为等价：分块串跑、全过才算过；注释写明原因），已随 pre-commit 全绿验证。
