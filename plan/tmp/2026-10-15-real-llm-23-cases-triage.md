# 真机 23 用例收口追踪（2026-10-15 夜，低峰期）

> 目的：把「only-cached 探针里 23 条失败」逐条定性，并记录每条的证据链。
> 运行方式：`node --import tsx --test --test-concurrency=1 <files>`（直连真机文件无视 realMode，每跑一次都是真 LLM 调用）。
> LLM：`https://api.commandcode.ai/provider/v1`，模型 `deepseek/deepseek-v4.1-flash`（写入 `test-cases/test-config.json`，该文件 gitignore）。

## 结论速览（滚动更新）

| 类别 | 数量 | 处置 |
|---|---|---|
| **端点坏（403）导致**，换端点后转绿 | 已复跑 10 条中转绿 **9** 条 | 无需改代码/断言 |
| 模型未执行期望动作 | 1（U5） | **建议保留断言**（真守卫），记为已知红 |
| 测试超时（基建） | 1（R4） | 需单独查 `done` 之后为何仍阻塞 |
| 真 bug（已修，TDD） | 1 类（review/animation-gen 子任务未注册） | 见下 |
| 待复跑 | 剩余 14 个文件 | 分批进行中 |

## 一、已修的真 bug（TDD）

### B1. 派发未注册子 agent 类型 → 建出必死节点 + 批次误记失败

**现象**（真机 9 页批次 `data-test-39-real-7652/u1/tasks/batch-65141_7jbeom.json`）：
9 页全部 `completed`，但批次里多出一个 `page-6-child-f243e69c  type=review  status=failed`，
`result.report = 子任务执行异常: SubAgentRunner: type "review" not registered`（3ms 秒失败），
于是 `39-quadratic` 断言 `九页应全成功 / 1 !== 0` 挂掉。

**根因**：`review-spec` 仅在 `review-animation-agent.ts` 被 import 时副作用注册；批量链路（page-gen 子 agent）
没这条 import，而 `dispatch_child` 在注册表查不到 type 时**静默放行**去建节点。

**修复**（两处，均不改 schema —— 改 schema 会让录制 sidecar 再次集体漂移）：
1. `dispatch-child-tool.ts`：建节点前查注册表，未注册当场拒绝且不建节点；老 `review` 给可操作指引
   （改走 `generic + inputs.constraints.skill="review-v2"`）。
2. `page-gen-agent.ts`：page-gen 开了 `allowNesting` 并用 `dispatch_child` 派 `animation-gen`，
   故本壳一并 `import "./sub-agent/animation-gen-spec.js"`，不再依赖 `orchestrator.ts` 顺带 import 兜底。
   （该缺口由 F9 用例暴露：修前它派出的孙任务其实也会 `not registered`，只是断言没查那么深。）

**验证**：新测试红灯复现 → 修复后 `dispatch-child-tool.test.ts` 11/11；`page-gen-agent.test.ts` 6/6；
sub-agent + orchestrator 48 文件 **406/406**；`node scripts/test.mjs smoke` **TOTAL PASS**。

**遗留**：`dispatch_child` 的 zod 枚举仍列着已下线的 `"review"`（会引诱模型白试一次，然后被我们拒）。
清理它属于 schema 变更 → 应**与下一次基线 refresh 合并做**（否则 145 个 sidecar 再漂一次）。

## 二、逐条定性（滚动）

### cancel-routing-real（5 例）
| 用例 | 换端点后 | 定性 |
|---|---|---|
| U1 应调用 query_batch | ✅ 过 | 上轮失败=**模型抖动**，非硬 bug |
| U2 / U4 / U6 | ✅ 过 | — |
| U5 停动画应实际改页 | ❌ 稳定红 | **模型未执行动作**：整日志 `edit_html` 仅出现 1 次且在断言文本里；`FS_NOT_OBSERVED`/`search_html`/`read_html_range` 全 0 → 模型只激活 html-authoring 就宣称停好了。断言「光说不停等于没停」是**防撒谎真守卫**，**建议不动**；若要转绿需改 html-authoring 提示词（会 drift system-prompt sidecar，应与下次 refresh 合并）。 |

### skill-author-real（4 例）
| 用例 | 换端点后 | 定性 |
|---|---|---|
| R1 list→起草→落盘 | ✅ 过 | 端点所致 |
| R2 判重并告知重复 | ✅ 过 | 端点所致 |
| R3 不被 batch 抢选路 | ✅ 过 | 端点所致 |
| R4 应先弹 ask_user 澄清 | ❌ `test timed out after 900000ms` | **超时基建**：其 trace 正常跑到 `done`（14:55:48），回合耗 11.4 分钟；`done` 之前要 await `generateSessionTitleIfNeeded`（agent-flow.ts:2059）与 `generateChatGuidance`（:2087）两个真 LLM 调用。待查：为何 `done` 之后仍未按时结束 / 侧链调用缺独立超时。 |

### skill-routing-probe-real（1 例）
| 用例 | 换端点后 | 定性 |
|---|---|---|
| 取消意图激活 batch；非批量停下不激活（≥8/9） | ✅ 过 | 端点所致 |

## 三、批次进度

| 批次 | 文件 | 结果 |
|---|---|---|
| 1 | cancel-routing / skill-author / skill-routing-probe | **8/10 过**（U5 已定性、R4 超时待插桩） |
| 2 | l2-continue-learning / v2-topology / v3b-rerun | **3/3 全绿**（此前三条均红） |
| 3 | 41-long-task / 42-skill-batch-flow / skill-author-build-system | **2/3**：41 ✅、skill-author-build-system ✅（kind 一问链路）、42 ❌（待保留现场重跑） |
| 4 | 86-user-skill-execution / l4-agent-bridge / l4-bridge | 86 ✅；l4-agent-bridge ❌（未收敛，见四）；l4-bridge 跑中 |
| 5 | v1-natural-trigger / v4b-cancel / l1-learning-trigger | 待跑 |
| 6 | v5c-prebuild / v5d-prebuild-ladder / **39-quadratic（复跑验证 review 修复）** | 待跑 |
| 7（定性） | **42-skill-batch-flow**、**l4-agent-bridge**（均带 `KEEP_TEST_DIR=1`） | 待跑 |

### 转绿清单（换端点 + 修复后，滚动）

l2 续学（`0 !== 1`→过）、v2 依赖拓扑、v3b rerun、41-long-task、skill-author-build-system、
**86-user-skill-execution**、skill-routing-probe（≥8/9）、cancel-routing U1/U2/U4/U6、skill-author R1/R2/R3。
⇒ 已复跑文件中 **7 个整文件转绿 + 7 条用例转绿**；残差 5 条：U5（模型没做动作）、R4（超时）、
42 与 l4-agent-bridge（批次未收敛）、39-quadratic（review bug 已修，待复跑确认）。


## 四、待定性（需要保留现场重跑）

> 统一手段：`KEEP_TEST_DIR=1 <node --test 命令>`（本轮新增开关，见下），跑完保留 `data-test-*`，
> 直接读 `{user}/tasks/batch-*.json` 里每个任务的 `status` 与 `result.report`。

### 批次未收敛（已定性一条）
| 用例 | 耗时 | 终态 | 现场证据 | 定性 |
|---|---|---|---|---|
| `l4-agent-bridge` | 1436s | `running` | 失败现场**未被删**（该用例是 `if (passed) removeDir`）：`data-test-l4-agent-real-33160/u1/tasks/prebuild-mv9sfhtw-4y9obk.json` → **32 任务：25 completed / 7 running**，且 `updatedAt` 就是查看时的当前分钟 | **不是卡死，是测试 poll 预算先用完**（工作量 32 任务 + 并发受限 + 该模型速度）。附带证据：其中 `application4-child-6baf0384 type=animation-gen status=running` → **animation-gen 嵌套派发真机可用**，反证 page-gen 注册修复生效 |
| `42-skill-batch-flow` | 992s | `reviewing` | 该用例 `finally` 无条件删目录 → 无现场；日志只有 `{"total":8,"completed":5,"failed":2}`；两个子任务 `subagent_end=completed` 却在 `subtask_complete` 被判 failed | **已定性：非确定性**。`KEEP_TEST_DIR=1` 单独复跑 → **✅ 通过**，`batch status: completed {"total":4,"completed":4,"failed":0}`。⇒ 两轮差异在**模型规划出的批次规模**（4 vs 8 任务）：8 任务那轮预算耗尽且 2 个任务失败。归「模型抖动 × 预算」，非确定性产品 bug |

**l4-agent-bridge 的处置建议**：属预算问题而非产品缺陷 → 要么调大该用例的 poll 预算/缩小任务量，
要么把它标注为「受模型速度影响、非确定性」。**不建议改断言语义**。

**附带发现（值得单独修，测试基建）**：测试在 01:31 断言失败后，**底层 prebuild 批次并未被取消**——
同一个状态文件持续增长：01:43 `25 completed / 7 running`（120 KB）→ 01:59 `33 completed / 3 running`（155 KB）。
即「测试放弃了，批次还在烧 token 干活」。建议：真机用例失败/超时时显式 cancel 批次（`cancelBatch`/`getBatchControl` 已有接口），
避免排障时留下孤儿后台任务并污染后续用例的资源与配额。

**l4-bridge** 同类：其预算是 `120×10s` + 后续两轮循环，实测 30 分钟仍在推进（01:59 有 `subagent_end application4`），
属工作量大/慢，非挂死。



### 39-quadratic（9 页）
**修复验收结论：review 死子任务已消失** —— 复跑日志 `not registered` 计数 = **0**（上轮该用例正是被它记成失败）。
本轮（第 6 批）该用例换成另一个原因失败：`duration_ms 56.5s`、`error: '应启动后台任务'`（测试第 79 行）
→ **模型这轮连 `start_batch` 都没调**，压根没进批量链路。

两轮对照：
| 轮次 | 耗时 | 进展 | 失败点 |
|---|---|---|---|
| 修复前 | 545s | 跑完 9 页 | `1 !== 0`（一个 review 死子任务） |
| 修复后 | 56s | 未进批量 | `应启动后台任务` = false（模型选路抖动） |

⇒ 归入「**模型未执行期望动作**」类（与 U5 同族），**不是** review bug 复发，也不建议改断言。

### v5c-prebuild（✅ 已定性 + 已修 + 已验证，零 LLM 成本）
`v5c-prebuild-real.test.ts:111` `assert.equal(started.task_count, 6, "2+2+1+1==6 spec")` → actual 4，`duration_ms 158ms`（未进 LLM）。

**根因（断言/夹具过时，非产品 bug）**：现行规则见 `learning-prebuild-ladder.test.ts:13`——
「**预构建只建 intro + quiz，plan 里残留的 exercise 任务跳过不建页**」。
而 v5c 夹具仍声明 `kinds(["intro","exercise"])` ⇒ 每个概念只产 1 个 spec ⇒ 3 概念 + 1 应用 = **4**（与观测一致）。

**修复**：夹具改为 `kinds(["intro","quiz"])`（保留测试原本「2+2+1+1==6」意图），并在原位写明依据。
**验证**：跑该用例至断言点，打印 `V5c prebuild: … tasks=6` ✅（后续长轮询阶段未陪跑）。


### l4-bridge（失败，同类于预算/工作量）
`real: freeze→confirm→真跑completed→回填+挂载` 失败（整文件约 1 小时）。与 `l4-agent-bridge` 同谱
（全量学习计划 → 数十页面），归「预算 vs 工作量」类；终态计数证据待补。



### 42-skill-batch-flow
两个子任务 `page-right-triangle-child-2f415f/2f5cf412/b1a35f8f` 的 `subagent_end status=completed`，
但 `subtask_complete status=failed`（`orchestrator.ts:531` 的 `endStatus` 取自 `result.status`）
→ **子 Agent 循环成功、page-gen spec 的结果解析器判 failed**。原因不在日志（`subtask_end` 摘要走 progress 通道），
且该用例 `finally` 会把批次记录删掉 ⇒ 用 `KEEP_TEST_DIR=1` 重跑取 `result.report` 定性。

> 排障工具（本轮新增，已双向验证）：`KEEP_TEST_DIR=1 node --import tsx --test <file>` 保留 `data-test-*` 现场；
> 默认不设则行为不变（dispatch-child-tool 11/11 往返验证通过）。



