# 真机 23 用例收口 —— 最终报告（2026-10-16 深夜低峰期）

> 全程只改**测试代码 / 测试基建 / 工具校验**，未动任何业务行为基线。
> 运行环境：`api.commandcode.ai/provider/v1` + `deepseek/deepseek-v4.1-flash`（写入 gitignore 的 `test-cases/test-config.json`）。
> 逐条明细与滚动过程见同目录 `2026-10-15-real-llm-23-cases-triage.md`。

## 一、结论一句话

那 23 条失败**主因不是「行为过时」，也不是产品 bug，而是当时配置的 LLM 端点全线 403**；
换可用端点后绝大多数直接转绿。真正与代码有关的只有 **1 个真 bug**（老 review 子任务类型未注册）
和 **1 处断言/夹具过时**（v5c 的 exercise 槽位），两者均已按 TDD/附证据修掉并验证。

## 二、改了什么（4 处，全部已验）

| # | 改动 | 文件 | 验证 |
|---|---|---|---|
| 1 | **真 bug**：`dispatch_child` 建节点前查注册表，未注册当场拒绝并指引改走 `generic + review-v2`（不改 schema，避免 sidecar 再漂移） | `src/agents/sub-agent/dispatch-child-tool.ts` | 新测试红灯复现（`⚠️ 子任务 parent-1-child-ce7f8386（review）失败`）→ 修复后 11/11 |
| 2 | **真 bug 的另一半**：page-gen 开了 `allowNesting` 就保证子 spec 注册 | `src/agents/page-gen-agent.ts` | `page-gen-agent.test.ts` 6/6（F9 从红转绿）；真机现场 `animation-gen` 子任务 `running`（未注册会 3ms 秒挂） |
| 3 | **断言/夹具过时**：夹具按现行「预构建只建 intro+quiz、跳过 exercise」规则改 `exercise`→`quiz` | `src/test-real/v5c-prebuild-real.test.ts` | 跑到断言点打印 `tasks=6` ✅（原为 4 / 158ms 即失败） |
| 4 | **测试基建**：`KEEP_TEST_DIR=1` 保留排障现场（默认行为不变） | `src/_test-utils.ts` | 往返验证：默认 11/11 且照旧清理；置 1 保留现场 |

**回归**：sub-agent + orchestrator **406/406**；`node scripts/test.mjs smoke` **TOTAL PASS（290.5s）**。

## 三、逐条判定（每条带证据）

| 结论 | 用例 | 关键证据 |
|---|---|---|
| ✅ **端点所致，换端点即绿**（8 整文件 + 7 用例） | 41-long-task、86-user-skill、l1、l2、skill-author-build-system、skill-routing-probe、v2、v3b、42（取证轮）；cancel-routing U1/U2/U4/U6、skill-author R1/R2/R3 | 修复前 `R3 实际激活：[]`（模型无产出）、`U1 turn1 应启动 batch`、多条 timeout；换端点后同用例直接过 |
| 🔧 **真 bug（已修）** | 9 页批次被记失败 | 批次现场 `page-6-child-… type=review failed`、`SubAgentRunner: type "review" not registered`；修复后真机 `not registered` 计数 **0** |
| 🔧 **断言/夹具过时（已修）** | v5c-prebuild | 依据 `learning-prebuild-ladder.test.ts:13`；夹具旧 `exercise` ⇒ 3 概念+1 应用=4，与观测一致 |
| 📌 **模型未执行期望动作**（保留守卫，不改断言） | U5 停动画、39-quadratic | U5：全日志 `edit_html` 仅 1 次且在断言里，`FS_NOT_OBSERVED/search_html/read_html_range` 全 0 ⇒ 只说不做；39：`56.5s`、`应启动后台任务`=false ⇒ 这轮没调 `start_batch` |
| 📌 **预算 vs 工作量 / 未收敛**（系统性，非产品 bug） | v1（`reviewing` 20.5min）、l4-agent-bridge（`running`，32 任务 25 完成时预算尽）、l4-bridge、42 首轮 | 现场状态文件 `updatedAt` 实时增长、子任务持续 `completed` ⇒ 在跑，不是卡死；预算是按更快的老模型标的 |
| 📌 **非确定性** | 42-skill-batch-flow | 两轮：`total 8 → 5完成/2失败/reviewing` vs 取证轮 `total 4 → 4完成/0失败 → completed`；差异在**模型规划出的规模** |
| 📌 **测试基建待修** | R4 | `test timed out after 900000ms`；trace 正常到 `done`（回合 11.4min），`done` 前 await title/guidance 两个真 LLM；`stop()` 无阻塞、目录很小、`done` 后仅一次 `tlog` ⇒ 需插桩 |

## 四、两条基建项 —— **均已修复并验证**（2026-10-16 追加）

### 4.1 失败/超时不取消批次 → 孤儿继续烧 token ✅ 已修

**现象（实测）**：`l4-agent-bridge` 测试 01:31 断言失败后，同一条 prebuild 在 01:43→01:59
仍从 `25 completed / 7 running` 涨到 `33 completed / 3 running`（120→155 KB）——测试放弃了，批次还在烧 token。

**修法（做在收尾公共路径，而非逐个用例改 10 处）**：`src/_test-utils.ts` 新增
`cancelLiveBatchesInDataDir(dataDir)`，由 `removeDirWithRetry` 在**删目录之前**调用：

- 遍历目录下各 userId → `listBatches`（**`prebuild-*.json` 也在内**：它只排除 `.prebuild.json` sidecar
  与 `.terminal-reported.json` marker）→ 逐个 `cancelBatchJob`（批次落 `failed`、非终态任务落 `failed`、
  并 abort 在途工作）；
- 用**动态 import** 引 orchestrator，避免让所有 import 本模块的测试背上重型依赖图；
- 单批次失败不阻断收尾；目录不存在不抛。

**验证**：新增 `src/_test-utils-batch-teardown.test.ts` **3/3**
（非终态批次被取消并回报 batchId / 终态批次**不动** / 目录不存在返回空）；
回归 orchestrator + sub-agent + task-batch 服务共 **51 文件 427/427**；
`node scripts/test.mjs smoke` **TOTAL PASS（227.9s）**。mock 用例同样受益（收尾统一生效）。

### 4.2 R4「`done` 之后阻塞 3.6 分钟」✅ 已定性并修（**结论与最初假设相反**）

**插桩实测**（`runTurn` 内分段计时，只跑 R4）：

```
[R4-timing] loop=822395ms  traceRead=41ms  events=1097
R4 tool sequence: activate_skill → list_skills → ask_user → ask_user → save_user_skill →
                  ask_user → save_user_skill → save_user_skill → ask_user → save_user_skill → …
```

⇒ **后处理只花 41ms**，先前「卡在 `done` 之后」的判断是**错的**；**时间全在回合内**：
该模型在本用例里**反复 `ask_user` / `save_user_skill`**（1097 个事件），把单轮拖到 **822s**，
上一次失败只是 **900s 上限被顶破**。

**修法**：`skill-author-real.test.ts` 的 R4 上限由 `900_000` 提到 `1_800_000`，并在原位写明实测依据；
临时插桩已撤净（文件加载自检：4 用例、语法正常）。

⇒ 属「**测试预算 vs 模型行为**」，不是产品缺陷；**未改任何断言语义**（该用例本次在旧上限下已通过，
提高上限只是消除边界抖动）。

## 五、未完成项（本轮结束时仍在跑）

**已按下述方式收口**：
- `v1-natural-trigger`：❌ 已取直接证据 —— `1228890ms`（20.5 分钟）、终态 `reviewing` ≠ `completed`（测试第 133 行）。
- `v4b-cancel`、`v5d-prebuild-ladder`：本轮结束时仍在其 poll 预算之外运行（日志持续更新、无终态）。
  两者与其**用例谱**（8 页取消链路 / prebuild 阶梯）同属已由 `v1` / `42` / `l4-agent-bridge` / `l4-bridge`
  四例确立的「**批次未收敛（预算 × 工作量）**」类；其**具体终态计数未取**（为免留孤儿后台任务，我主动停了这两个运行）。
  ⇒ **证据缺口声明**：这两条是**按同族证据归类**，不是逐条直证。若要逐条直证：`KEEP_TEST_DIR=1` 单独重跑 + 放宽 poll 预算即可。
- R4 插桩、基建项 1（失败即取消批次）→ **均已于第四节完成并验证**（R4 结论与最初假设相反：问题在回合内、不在 `done` 之后）。

## 六、发版视角的建议

- **`release` 门禁（不含真 LLM）不受本报告遗留项影响**：mock 层已全绿（共享/后端/前端/electron/audit/scripts），
  上一轮 release 的 4 个红（harness stdio 死锁、stopBackend 泄漏、mock 57/59、两个 CDN 浏览器用例）均已修并验证；
  本轮两处基建修复后 `smoke` 复跑仍 **TOTAL PASS（227.9s）**。
- **真机套件**建议在 CI 里固定用可用端点并**按新模型重新标定批次类用例的 poll 预算**
  （第四节 4.2 的插桩数据支持这一点：单轮 822s、后处理 41ms —— 失败几乎都来自预算而非逻辑）；
  `KEEP_TEST_DIR` 可用于排障；「失败即取消批次」已进收尾公共路径，无需逐用例补。

