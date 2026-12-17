# 上下文存档：嵌套 dispatch_child 的 page-gen 缺 runtime（硬 bug，已修复）

> 状态：已修复（方向 B，2026-09-10）：`pageGenRuntimeOf` 缺失回落 `{ selfCheckMode: "auto", createdNodeIds: [] }` 并写回 `input.runtime`（resultParser 通道）；`dispatch-child-tool.ts:252` 错误注释已修正；单测旧抛错断言翻转 + 新增回落断言 + T9 嵌套真跑（child artifacts 非空+落盘）。
> 附带发现（修测试时）：固件手写 node.json 须用合法枚举（status/node_type），否则 MapService schema 校验炸——与本 bug 无关，已顺手修正 T9 固件（`subject`→`knowledge`）。
> 日期：2026-09-09 ｜ 来源：R3-V1-R4 真机现场
> 现场保留：`packages/backend/data-test-v1-real-23748/`（gitignored，勿删）

## 1. 现象

R3-V1-R4 轮 review 阶段，planner 派了 2 个 `dispatch_child` 嵌套任务
（`page-gen-hu-xi-zuo-yong-child-c4de210c`、`page-gen-zheng-teng-zuo-yong-child-8120c1f4`，
均为 page-gen 类型），双双秒失败，报告同为：

```
子任务执行异常: page-gen spec: selfCheckMode missing in runtime
```

## 2. 根因（已钉死，非猜测）

- 抛错点：`packages/backend/src/agents/sub-agent/page-gen-spec.ts` → `pageGenRuntimeOf()`，
  `input.runtime` 无 `selfCheckMode` 即 throw。该要求早于本 Loop 存在（非本轮引入）。
- 调用链：`dispatch-child-tool.ts:224-261` 直调 `runSubAgent(childInput)`，
  其中 `:252-256` 注释明写"child 的 runtime：**不填**"，并断言
  "page-gen/review/explore：无 runtime 需求"——**该断言是错的**（至少对 page-gen
  自 selfCheckMode 开关引入起即错；animation-gen 的自举注释倒是真的：它从
  inputs.filename + ctx 拼 htmlPath，selfCheckMode 默认 auto）。只是此前真机从未走进
  嵌套 page-gen， bug 一直潜伏。
- 触发条件：`dispatch_child` 的 childSpec.type == "page-gen"（planner 在 review 重规划
  时偶发此招；R3-V1-R4 的 planner 在"学科占位受限"后走了这条路）。
- 注意与本 Loop 其他改动的关系：R2 加的 `createdNodeIds` 初始化挂在
  `pageGenRuntimeOf` 的 selfCheckMode 检查**之后**，不背此锅；修本 bug 时顺手保证
  新字段在嵌套路径同样可用（`??= []` 已防 undefined，无需额外动作）。

## 3. 为什么暂缓（用户决策）

R3 当时上下文已深（V1 四连轮 + 写时校验回滚 + 派发校验），再修嵌套链会把
"派发校验有效性验证"和"嵌套修复验证"搅在一起。且嵌套 page-gen 是低频路径
（正常 planner 极少在 review 里 dispatch_child 建页），失败形态是**可见失败**
（failed + 明确报告），非静默丢失，不阻塞 Loop 主结论。

## 4. 修复思路（供接手 session，不等同于方案评审）

- 方向 A（契约派）：`dispatch-child-tool` 构造 childInput 时透传/构造 runtime
  （`{ selfCheckMode }` 取值来源需定：沿用父的？读 config？默认 auto？），并删掉
  `:252-256` 的错误注释，改为"child spec 的 runtime 由本工具按 spec 类型装配"。
- 方向 B（自举派）：`pageGenRuntimeOf` 对缺失 selfCheckMode 回落默认 auto
  （与 animation-gen 对齐），dispatch_child 保持不填。改动最小，但把"显式配置"
  变成"静默默认"，与现有 `throw` 的显式哲学冲突，需评审。
- 无论哪个方向，回归：`dispatch-child-e2e.test.ts` T6（现有嵌套用例）+
  新增"嵌套 page-gen 真跑过 create_node"的 mock 用例（断言 child artifacts 非空）。
- 现场 batch：`data-test-v1-real-23748/u1/tasks/batch-*.json`（2 个 child 任务 failed，
  report 即本错）；trace 含 `dispatch_child` 调用链。

---

## 5. 同类第二例：嵌套 review 缺 runtime（已修复，2026-10-04）

**现象**：DEV 批次 `batch-16580_8wi457`（预构建「系统的学习力学」）里 2 个 review
孙任务 3ms / 5ms 秒挂：

```
子任务执行异常: review spec: htmlPath/nodeDir/reviewState missing in runtime
```

- `page-gen-gravity-and-weight-intro-child-e49bcaed`
- `page-gen-simple-machines-intro-child-bb92d149`

**同根因**：`dispatch_child` 直调 `runSubAgent` 跳过薄壳，不填 runtime。
page-gen 上一轮修好了（方向 B 回落默认），**review 当时被明确留作"嵌套仍不支持"**
（`dispatch-child-tool.ts` 旧注释："explore bodyContent、review 路径类字段无法默认"）。

**但该判断错了**：review 的路径类字段**可以从 inputs 推出来**——父派子时本来就透传
`nodeId` + `htmlFilename`，加上 ctx 的 dataDir/userId 即可推出 htmlPath/nodeDir。
它当年不可自举，只是因为没人写这段推导，不是原理上不可默认。

**本轮修复（方向 B 自举派，与 page-gen 同款）**：
- `review-spec.ts` 新增 `bootstrapReviewRuntime()`：runtime 完整则原样返回；缺失则从
  `inputs.nodeId + inputs.filename` 重建 htmlPath/nodeDir/reviewState，并**写回
  `input.runtime`**（否则 `edit_html` 递增的 `editsApplied` 到不了 resultParser，
  artifacts 照空——同 page-gen 的写回理由）。
- 刻意的**不回落** `ctx.nodeId`：嵌套路径下它是父任务的节点，拿它审查会静默读父的
  HTML，比直接失败更坏。缺参一律抛可读错误。
- `dispatch-child-tool.ts` 新增 review 前置校验（与既有 animation-gen 校验同款）：
  缺 nodeId/htmlFilename 时**不建节点**、直接退回让父补参，避免产出必死节点。
- 顺带修正该文件里"review 嵌套仍不支持"的过期注释。

**回归**：`dispatch-child-e2e.test.ts` T10（嵌套 review 端到端，锁死不再秒挂）、
T11（缺参被前置校验拦下、不建节点）；新增 `review-spec-runtime.test.ts` 8 例
（自举、写回、共享 reviewState、三种缺参、不回落 ctx.nodeId、薄壳路径原样返回、
`canResolveReviewRuntime` 一致性）。

**同类第三例（已修，2026-10-04）**：`explore` 的 `bodyContent` 同样靠 runtime 注入
（`explore-spec.ts` 缺失即抛）。它的字段**确实推不出来**——bodyContent 是预读的大段正文，
不在 inputs 里。所以走的是**方向 A**：给 `SubAgentSpec` 加 `buildRuntime` 契约，
由 `dispatch_child` 在**建节点之前**调用它装配 runtime；explore 的实现自己去读盘
（filename 缺省时 `findPrimaryHtmlFile` 兜底，与薄壳同语义）。装配失败（缺 nodeId /
文件不存在 / 节点无 HTML）→ 退回给父 LLM 可读提示，**不建必死节点**。

至此四种 spec 的嵌套 runtime 都有了着落：

| spec | 来源 | 机制 |
|---|---|---|
| page-gen | 自举 | `selfCheckMode` 回落 `auto`、`createdNodeIds` 新建 |
| animation-gen | 自举 | `htmlPath` 从 `inputs.nodeId + filename` 拼 |
| review | 自举 | `bootstrapReviewRuntime` 重建 htmlPath/nodeDir/reviewState |
| explore | **装配（方向 A）** | `buildRuntime` 真去读盘取 bodyContent |

红线：`buildRuntime` 只允许读盘/纯计算，**不得发 LLM 调用**（父 agent 在
`dispatch_child` await 期间不调 LLM，execute 内新增 LLM 调用会导致父链死锁）。
