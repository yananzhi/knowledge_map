# 真实 LLM 录制回放改造 — 执行文档（P0/P1/P2）

> 阅读提示：本文先用具体例子讲清基本概念，再逐步剖析现状与目标机制。每个抽象机制都配有“具体场景”。
> 范围：`design_doc` worktree（已同步 `dev` 最新 `4814205`）。只写文档，不改代码。执行时再按本文开工。
> 对标：`D:\work_dir\deepseek-harness`（`snapshots/` + `llm-replay` + `session-snapshot` 三车道）。

## 0. 基本概念定义（先把这些对应清楚）

### 0.1 一次 LLM 交互（Round）

**定义：一次 LLM 交互 = 一次 `doStream` / `doGenerate` 调用，收回来一个响应。**

响应不是一段文本，而是一个“工具调用或文本 + 工具执行结果”的对子：

```json
// RoundRecording（recording-model.ts:27-31）
{ "response": { "toolCalls": [...] }, "toolResults": [{ "toolName": "...", "accepted": true, "result": "success" }] }
{ "response": { "text": "好的，我来帮你创建一个分数节点！" } }
```

具体场景（`02-create-fraction-node` 真机跑一轮）：

- Round 1：LLM 返回 `toolCalls:[{toolName:"create_node", args:{node_id:"math-fraction", parent_id:"math", ...}}]`，执行器真建目录 + 写 `node.json/mastery.json/*.html`，回灌 `toolResults:[{accepted:true,result:"success"}]`。
- Round 2：LLM 返回 `text:"好的，..."`，无工具，step 结束。

### 0.2 一个 Step / 一个 Case

**定义：一个 Step = 一条用户消息 + N 个 Round，直到 LLM 只回文本。**

```json
// StepRecording（recording-model.ts:33-38）
{ "user_message": "我想学分数", "selected_node_id": "math",
  "rounds": [ { "response": { "toolCalls": [...] }, "toolResults": [...] }, { "response": { "text": "..." } } ] }
```

**定义：一个 Case = `case.json` 声明（steps + expected）+ `recorded-responses.json`（各 step 的录制）。**

具体场景（`02-create-fraction-node/case.json:1-61`）：1 个 step（`user_message:"我想学分数"`，`selected_node_id:"math"`），`expected` 断言 `nodes/math-fraction/node.json` 存在且 `fields.id=="math-fraction"`、`math/node.json` 的 `children` 含 `math-fraction`。

### 0.3 prompt_hash（当前最痛的门）

**定义：`prompt_hash = SHA256({systemPrompt 全文, tools 按名排序后的 name+inputSchema, guardConfig, loopBreakerConfig})`。**

代码：`recording-model.ts:207-219 computePromptHash`；组装：`run-case.ts:328-369 computeCurrentPromptHash`（run1）、`376-410`（run2-learning）。

具体场景：只给 `update_node` 加一个可选参数 `switch_display_page`（`inputSchema` 多一个 key），`tools` 部分变化 → hash 整体变化 → 该 case 的 `recorded-responses.json.prompt_hash` 与现算值不等 → 按 `run-case.ts:303/314` 整文件判死（`only-cached` skip，`mixed` 打真机覆盖）。

进 hash 与不进 hash（实测结论，`guided-learning-hash.test.ts:46-50`）：

| 输入 | 进 hash？ |
|---|---|
| `systemPrompt`（BASE + Skill manifest + 双激活协议，`run-case.ts:367`） | 是 |
| 工具名 + `inputSchema`（按名排序，`recording-model.ts:213-216`） | 是 |
| 工具/skill 的 `description` 文字 | 否 |
| `guardConfig`（建节点上限、Unicode 数学正则 source、敏感词，`run-case.ts:357-361`） | 是 |
| `loopBreakerConfig`（`run-case.ts:362-365`） | 是 |
| 工具顺序 | 否（sorted；顺序由 `tool-order-snapshot.test.ts` 另锁） |
| 条件段（`buildSystemPrompt` 的 SIMPLE/SINGLE_FILE/上下文块） | 否（盲区，待 T12） |

### 0.4 四种 realMode（`run-case.ts:284-322`）——以下为改造前现状

> P0 落地后变为五种：`mixed` 失配不再写盘（P0-1），新增 `refresh`（P0-3，hash 失配也回放、断言全过后只刷 hash）。现行语义以 `AGENTS.md` 的 realMode 表为准，本节保留改造前快照。

设 `hit = 录制文件存在 && prompt_hash 相等 && steps[stepIndex] 存在`：

| realMode | hit=true | hit=false | 写盘？ |
|---|---|---|---|
| `force-real` | 真机 | 真机 | 不写 |
| `force-real-and-record` | 真机 + 录 | 真机 + 录 | 写（覆盖） |
| `mixed-cache-test`（默认） | 回放（0 token） | 真机 + 录（隐式自愈） | 写（覆盖） |
| `only-cached` | 回放（0 token） | `SkipCaseError → t.skip` | 不写 |

环境变量 `TEST_REAL_MODE` 注入子进程（`run-tests.ts:222-225`），各 `*-real.test.ts:10` 读取。

### 0.5 harness 的三个词（本文统一口径）

- **replay**：keyless 默认，只读回放，从不写盘。从不用 `.env`（`vitest.snapshot.config.ts:29-37` 只有 `record` 才读 key）。
- **record**：要 key，transcript 行为真变才用，写新世代，永不删旧世代。
- **refresh**：keyless，replay 输入仍有效、只是 prompt/输出变时用，重写 sidecar + comparable 输出。

---

## 1. 现状剖析：为什么“改点提示词就重录”

### 1.1 一次 `runCase` 的真实走法（`run-case.ts`）

```
┌── runCase(caseDir, {forceMode:"real", realMode}) ─────────────┐
│  读 case.json → mode="real"                                    │
│  dataDir=<cwd>/data-test/<caseId>；清掉重建，seed 初始数据      │
│  promptHash=computeCurrentPromptHash()   // run1 形状           │
│  recordedData=loadRecordedResponses()                          │
│  写盘 active config `real-llm`（agent-flow 从盘读）             │
│                                                                │
│  ┌── step 0 ────────────────────────────────────────┐         │
│  │ resolveStepModel(0, realMode, recorded, hash)     │         │
│  │  hit? → mock（0 token，回放 rounds）              │         │
│  │  miss + mixed/record → 真机 + recorder 拦截       │         │
│  │  miss + only-cached → SkipCaseError               │         │
│  │ executeAgentFlow(...) → 跑真工具/真文件            │         │
│  └──────────────────────────────────────────────────┘         │
│  stepRecordings.size>0 → trySaveRecording()  // ← 在断言之前   │
│  写 dataDir/run-result.json；返回给测试文件做断言               │
└───────────────────────────────────────────────────────────────┘
```

关键行号：`resolveStepModel 284-322`，`computeCurrentPromptHash 328-369`，`trySaveRecording 416-450`，写盘点 `696-698/953-955`，divergence 只 warn `560-576/819-834`。

### 1.2 痛点场景 1：改两个参数，全量重录 1.5h

具体场景：09-19 给 `update_node.switch_display_page` / `merge_nodes.keep_pages` 加参（仅 `inputSchema` 多 key）→ 双基线（`guided-learning-hash.test.ts:57/78`）齐变 → 约 55 份录制旧 hash → `only-cached` 串行 `skipped=N`，`mixed` 逐个打真机覆盖。M13 已交过一次“重录税”（T10 串行收口 `61/59/2/skipped 0`），binding 漂移后又欠约 55 份（`plan/tmp/todo/2026-09-19-binding-drift-leftovers.md:36-39`）。

根因：hash 是整文件一级一刀切，且 `mixed` 默认隐式自愈（miss 就打真机写盘），没有 harness 式的 “replay 只读 + record/refresh 显式分开”。

### 1.3 痛点场景 2：断言失败照写盘，方差固化成恒红

具体场景：`20-learn-essay` 一次“模型规划了但当轮没建节点”的方差流被 `trySaveRecording` 写进录制（写盘点在断言之前，代码与 AGENTS.md “断言全过才写”不符，`binding-drift-leftovers.md §9:129-132` 已立为基建坑）→ 之后 `only-cached` 恒红。

```
真机跑（方差） → trySaveRecording（无条件写） → 断言失败 → 下次回放必红
       ↑ 写盘在前，断言在后 —— 顺序反了
```

### 1.4 痛点场景 3：并发录制污染，必须串行

具体场景：M13 log `344-361`：8 回放失败中 7 个并发污染，`06` 单独重录后立刻回放 pass → 结论“录制必须串行”。`npm run test:real:record` 默认走 `node --test` 并发，串行只能靠 `test:all --test-concurrency 1` 或 `_record-all.ts` 逐个串行（2s 间隔），后者不是默认。

### 1.5 痛点场景 4：review 子轮不进录制，永非 0-token

具体场景：录制/回放分支只传 `model/intro/quizEval` 三 override（`run-case.ts:808-818/844-859`），不传 `reviewModelOverride`（`851-865`）→ 回放时子代理仍打真机（`m13-leftover-todos.md:55-56`，`19/82` 抖动直接来源，M13 log `326-328/454-458`）。

---

## 2. 对标剖析：harness 为什么改 prompt 不重录

### 2.1 标本：`snapshots/session/text-turn/`（8 文件，无 input.json）

| 文件 | 作用 |
|---|---|
| `snapshot.yml`（10 行） | manifest：`scenario/profile/composition/header.class/recording`，无 hash |
| `session.jsonl`（v0）+ `session.v1.jsonl` | 父角色双世代，replay 只选数字最大者 |
| `system-prompt.expected.md`（30 行） | prompt 全文 sidecar |
| `tool-schemas.expected.json` | tool 全量 sidecar（`initial + changes`） |
| `cordis.yml` / `model.cordis.yml` / `cordis.snapshot.yml` | composition patch：live 用前者，replay 用后者 |
| `writer.expected.jsonl`（历史才有） | native writer 输出 oracle，非回放输入 |

`session.jsonl` 头两类行即见设计（实测 `head -c 3000`）：

```json
{"type":"session","version":0,"id":"{{session:1}}","cwd":"{{cwd}}",...}
{"type":"request/header","data":{"header":{... "system":"{{system}}","tools":"{{tools}}"},"reason":"initial"}}
```

prompt/tool bulk 不在主体，只存 `{{system}}/{{tools}}` token，全文在 sidecar。归一化（`normalizeSessionSnapshot`）负责：路径→`{{cwd}}`、id→`{{session:N}}/{{message:N}}`、时钟清零、system 文本与 tool schema 打洞。

### 2.2 回放为什么不受 prompt 编辑影响

`llm-replay/README.md:68` 原话：fixture 保留 header + 全事件 payload，但回放物化 validation-only 值，派生只读 Assistant 沉降。

```
live 跑一次 → session.jsonl（含 assistant/message|attempt 的 compact stream）
                    ↓ deriveReplayScript（按 log 顺序展开成 {kind:chunks}）
replay：真 loop + 真工具 + 真持久化，唯一假的是 LLM stream（按脚本喂 chunks）
                    ↓ assertConsumed（没消费完直接 fail-loud）
diff：归一化 session + 通知 + sidecar + workspace.expected/ 完整树
```

`verifyHeaders`（`sdk.snapshot.ts:725-784`，`headless.snapshot.ts:713-765`）每次把 pin 的 header + sidecar 重组成期望，对实际每次 `request/header` 精确 `toEqual`。改 prompt 会红，但红在 sidecar diff（可审），回放输入照样有效。更新二选一：输入有效→`refresh`（keyless）；transcript 真变→`record`（要 key）。

### 2.3 子 agent 与失败模式（我们 P2 10 的对标）

- 父子按角色存：`session[.vN].jsonl` + `session.<ordinal>[.vN].jsonl`，live session id 每次随机，回放按首次调用顺序绑定（parent 先 stream 先认领），游标独立，多出的 live session 直接 fail-loud 让作者重录。
- durable 沉降还原不了的两种失败（pre-chunk throw 无 stream 成员；cancel/hang 需非终止）才用 `replay.override.json` sidecar（裸 `ReplayEntry[]` 整体替换，或 `{patches:[{at,entry}]}` 按 0-based call 索引替换/追加 retry）。

### 2.4 断言双轨（我们 P1 6/7 的对标）

- snapshot 车道：归一化 session + sidecar + `workspace.expected/` 完整树精确相等；`workspace.final:true` 才允许变 workspace，否则 final 必须等于 initial（`headless.snapshot.ts:1191-1196`）。
- e2e 车道（`real-model.e2e.ts / coding-task.e2e.ts`）：只验世界——在 agent 外重读文件/重跑命令、untouched 文件 byte-identical、final 文本只 `contains`。可见，这是“有意脆弱但作用域收窄”（exact golden + token 化）vs “世界效果兜底”的组合，不是模糊断言掩盖漂移。

---

## 3. 执行方案

总顺序：P0 止血 → P1 关键一跃（第 5 条）→ 其余按需。每个条目含：目标、改动清单、走法变化（before/after）、验证、回滚。

### P0-1. `mixed` 失配只打真机不写盘（拆隐式自愈）

- 目标：`mixed` 回到 harness `replay` 语义（只读），写盘只属于显式 `record`。
- 改动：`run-case.ts:301-310`（`mixed-cache-test` 分支 miss 时仍返回 `{type:"record"}` 但标记 `transient:true`，`trySaveRecording` 跳过 transient）；或更直接：新增 `RecordMode` 参数 `allowWrite`，`mixed→false`，`force-real-and-record→true`。
- 走法变化：

```
before：mixed + hash 失配 → 真机 → 覆盖录制（下次 hash 对上，但内容可能是方差）
after ：mixed + 失配 → 真机 → 不写盘（跑完只验，不断言写盘；录制目录 git status 干净）
```

- 验证：任选一有录制用例，临时改 `BASE_SYSTEM_PROMPT` 加一空行，跑 `mixed`，断言 `git status --short` 无 `recorded-responses.json` 改动，且用例按真机行为跑完。
- 回滚：删 `transient` 标记即回。
- 工时：0.5 天。

### P0-2. 写盘门加断言（治方差固化）

- 目标：断言失败不覆盖录制。
- 改动：`run-case.ts:696-698/953-955` 写盘点后移——`runCase` 只返回 `stepRecordings`（不写盘），由各 `*-real.test.ts` 在断言全过后显式调 `saveRecording()`；或最小改动：`runCase` 接受 `onPass: () => boolean` 回调，测试文件在 `try{断言}catch{标记失败}` 后决定。同步修正 AGENTS.md “断言全过才写”与代码不符的描述。
- 走法变化：

```
before：真机 → 写盘 → 断言（失败也已固化）
after ：真机 → 断言 → 通过才写盘（失败则 rounds 丢弃，录制不动）
```

- 具体场景：重放 `20-learn-essay` 方差（规划了但当轮没建节点）：before 会覆盖录制导致恒红；after 断言失败→不写→录制保持上一个好的版本。
- 验证：构造一必失败断言的临时用例跑 `record`，确认录制文件 mtime/hash 不变。
- 回滚：恢复写盘点位置。
- 工时：0.5-1 天（含 74 个 real 测试文件的封装迁移，建议先加 `runRealCaseAndSaveOnPass` helper，逐批切）。

### P0-3. 新增 keyless `refresh`（纯 prompt 改不打真机）

- 目标：`refresh` 只重跑回放 + 更新 `prompt_hash`（+ 后续 P1 的 sidecar），0 token。
- 改动：`recording-model.ts:12-16` 加 `"refresh-hash"`（或复用 `only-cached` 但改写 hash）；`run-case.ts:resolveStepModel` 加分支：hit（按新口径，见 P1-5）→ mock 回放；miss 但 `refresh` → 仍 mock 回放（不打真机），仅在断言通过后更新 `prompt_hash` 为现算值。`package.json` 加 `test:real:refresh`。
- 走法变化：改两行 prompt 文案后，跑 `refresh`（0 token）→ 全绿 + hash 更新 → 提交 diff 人审；只有 transcript 行为真变（换工具、换路由）才跑 `record`。
- 验证：改一 description（不进 hash 的字段）+ 改一 prompt 文案，分别跑 `refresh`，确认 0 token（无 `[llm-fetch]` 出站）且 hash 更新。
- 工时：0.5 天（若与 P1-5 同做，可合并）。

### P0-4. 录制默认串行

- 目标：`test:real:record` 不再默认并发污染。
- 改动：`run-tests.ts` 对 `real:record` 默认 `--test-concurrency 1`（或文档强制用 `_record-all.ts` 串行驱动器：2s 间隔、多轮重试）；`test.mjs` 相应透传。同步更新 AGENTS.md 命令表。
- 验证：连续两次串行 `record` 同一用例，回放均绿。
- 工时：0.5 天。

### P1-5. hash 拆 sidecar（关键一跃）

- 目标：prompt 文字改只红 sidecar golden，不判录制死。
- 改动清单：
  1. `computeCurrentPromptHash` 保持不动（仍算全量 hash 供基线守护），新增 `exportCurrentHeaderSidecars(caseDir)`：从同一输入导出 `system-prompt.expected.md`（`run-case.ts:367` 的 `systemPrompt` 全文）+ `tool-schemas.expected.json`（`tools` 的 `{name, description, inputSchema}` 全量，按名排序）。
  2. `RecordedResponses` 加 `header_hash`（tool 名集合 + `inputSchema` 结构 hash）与 `prompt_text_hash`（system 全文 hash）双字段；`resolveStepModel` 回放判定只看 `header_hash`（tool 名集合一致）+ `steps[i]` 存在（assertConsumed 语义：轮数消费完），不再看 `prompt_text_hash`。
  3. 新增 `verifyHeaderSidecars`（对标 `verifyHeaders`）：回放后把实际请求的 header 与 sidecar 精确比对，不一致即红（有意脆弱，但作用域限于 sidecar diff）。
- 走法变化（以 `02` 为例）：

```
before：system 加一句“回答要简洁” → 全量 hash 变 → only-cached skip → mixed 打真机覆盖
after ：system 加一句 → header_hash 不变 → 回放照跑（0 token）→ verifyHeaderSidecars 红（diff 即新增的那句）→ 人审 → refresh 更新 sidecar → 绿
```

- 试点：先 `02-create-fraction-node` + `20-learn-essay` + `93-update-node-binding-preserve` 三个（覆盖建节点/学习流/绑定三个形状）。
- 验证：三试点分别改 prompt 文案（header_hash 不变）确认回放有效 + sidecar 红；改 `inputSchema`（header_hash 变）确认判死 + 需 `record`。
- 回滚：`resolveStepModel` 切回整 hash 比对；sidecar 文件保留无害。
- 工时：2-3 天（含三试点 + `guided-learning-hash.test.ts` 双基线同步更新）。

### P1-6. toolResults 从 warn 升级为契约断言

- 目标：Codex 式 `function_call_output` 契约——tool 名/参数/accepted/result 精确断言，orphan `call_id` 直接 fail。
- 改动：`run-case.ts:560-576/819-834` 的 divergence `console.warn` 加严：新增 `strictToolResults` 开关（默认先只在三试点开），`accepted/result` 不一致即抛；`recording-model.ts:RoundRecording` 加 `callId` 配对字段（当前只记 toolName+args，需补 id 以抓 orphan）。
- 具体场景：录制中 Round 1 调 `create_node` 返回 success，回放时同一轮工具被 guard 拒绝（rejected）→ before 只 warn 照过；after（strict）直接红，逼作者确认是行为变更还是录制过期。
- 工时：1 天。

### P1-7. `workspace.expected/` 思想试点（收紧 real 断言）

- 目标：real 断言从“树搜索兜底存在性”收紧为“声明式终态”。
- 改动：`test-real/_helpers.ts` 新增 `assertFinalWorkspace(caseDir, expectedTree)`（对标 `captureWorkspaceSnapshot`）：终态文件树完整比对（存在 + 不存在 + 关键文件 byte-identical，如 `coding-task.e2e.ts` 断测试文件 byte-identical 防作弊）；三试点各写一份终态声明，未声明的变更即红。
- 工时：1 天（试点），全量铺开另计。

### P2-8. 录制版本化

- 目标：`record` 只追加新世代（`recorded.vN.json`），不覆盖；`only-cached` 选最大世代；历史声明保留。
- 改动：`recording-model.ts:225-249` I/O 加世代选择（`sessionFixtureName` 语义：`recorded.json` 为 v0，`recorded.vN.json` 为正世代）；`snapshot.yml` 式小 manifest（`case.json` 加 `sessionFormat` 字段，声明保留的历史世代）；corpus 测试校验迁移（对标 `session-format-corpus.spec.ts`）。
- 工时：3-5 天。建议 P1 跑稳 2-4 周后再做。

### P2-9. 真机收敛（CI 默认 0 token）

- 目标：CI 默认只跑 `only-cached`；真机移到独立 workflow（有 key 跑，无 key 自跳过，不阻塞默认 CI）；`mixed` 留本地。
- 改动：`scripts/test.mjs:all` 的 `backend:real` 从 `mixed` 切 `only-cached`；新增 `backend:real-live`（`force-real`，需 key，自跳过）；CI workflow 加 key preflight（无 key 硬 fail 防自跳过假绿，对标 `e2e.yml`）。
- 工时：1 天 + CI 联调。

### P2-10. 子 agent 轮进录制

- 目标：回放真正 0-token（含 review/intro/quizEval 全 override）。
- 改动：`run-case.ts:808-818/844-859` 回放/录制分支补 `reviewModelOverride`（+ 漏掉的其他子轮 override 全量审计）；`recording-model.ts` 的 recorder 覆盖对应模型。
- 验证：`89`（回放非端到端 0-token，M13 log `326-328`）在无 key 环境跑 `only-cached` 全绿且无出站。
- 工时：0.5-1 天。

---

## 4. 试点与 rollout

1. 试点三用例：`02-create-fraction-node`（建节点基本盘）、`20-learn-essay`（方差重灾区，验 P0-2）、`93-update-node-binding-preserve`（绑定形状，验 P1-5 header_hash）。
2. 顺序：P0-1 → P0-2 → P0-4 → P0-3 → P1-5（三试点）→ P1-6/7（三试点 strict）→ 全量铺开 → P2。
3. 每次改 prompt 的新流程：

```
改 prompt/工具文案 → 跑 refresh（三试点，0 token）→ 看 sidecar diff → 人审 → 提交
改工具结构/路由 → 跑 record（三试点，串行）→ 看 transcript diff → 人审 → 跑 only-cached 全绿 → 提交
```

4. 不做事项：暂不引入完整 session JSONL 事件流（成本过高，rounds + sidecar 已够）；暂不搞多世代保留（P2-8 前只保留最新）；e2e 世界效果 lane（harness `test:e2e`）暂不单独立项，先用 P1-7 试点代替。

---

## 5. 执行记录：P0 已落地（2026-09-21）

按 §4.2 顺序 P0-1 → P0-2 → P0-4 → P0-3 实施，P1/P2 未动。改动与验证：

| 条目 | 落地 |
|---|---|
| **P0-1** mixed 只读 | 新增纯函数 `recording-model.ts:shouldPersistRecording({realMode, recordedSteps, existingSteps})`——写盘只属于 `force-real-and-record`（需新 rounds）与 `refresh`（需既有录制）。`run-case.ts` 两处写盘点（runCase / runCaseStreaming）改走该门；mixed 失配仍打真机但 rounds 丢弃，并打 `[record] …按设计不写盘` 警告（可观测性）。单测 `should-persist-recording.test.ts`。 |
| **P0-2** 断言先行 | `runCase` 新增 `deferSave` 选项 + 结果新增 `saveRecording()` 闭包；编排抽成纯函数 `_runner/deferred-save.ts:assertThenSave`（先断言、后写盘，断言抛错则原样上抛且不写）。`_helpers.ts` 新增 `runRealCaseAndSaveOnPass(caseId, opts, assertions)`。三试点（`02` / `20` / `93`）+ 生成器模板已迁移。单测 `deferred-save.test.ts`(6) + `defer-save.test.ts`(2) 锁顺序契约。 |
| **P0-4** 写盘模式串行 | 判定抽成 `_runner/real-concurrency.ts:resolveEffectiveConcurrency`（record **与 refresh** → 默认 1；显式 `--test-concurrency` 尊重用户；mock 不干预），`scripts/run-tests.ts` 改为调用它。单测 `real-concurrency.test.ts`(7)。 |
| **P0-3** keyless refresh | `RealMode` 加 `"refresh"`；`resolveStepModel` 的 refresh 分支**不比对 hash**、有录制即回放、无录制同 only-cached skip；`runCase` 中 refresh 恒 `effectiveDeferSave=true`（安全默认：未迁移用例不会在断言前把新 hash 写进去）；`trySaveRecording` 去掉"零新录制步就 return"的早退（refresh 正是零新步、steps 逐项复用）。命令：`npm run test:real:refresh` / `node scripts/test.mjs backend:real:refresh`。单测 `refresh-mode.test.ts`（3 个 keyless 端到端：失配仍回放、写盘前文件不动、saveRecording 后 hash 刷新且 steps 不变、无录制则 skip）。 |

**验证**：`npm run build`（backend tsc）绿；上述 5 个单测文件共 25 用例全绿；三试点 `only-cached` 回放绿（02 回放，20/93 无录制 → skip）；`02` 在 `force-real-and-record` 下真机跑通并写出录制（随后还原为原录制，保持本次 diff 只含框架改动）。

**新发现（本次未修，属 P2-10 家族）**：`refresh`/`only-cached` 回放时，**图外的子 LLM 调用仍会按盘上真实配置出站**——实测 `learning-planner`（`decompose_learning_goal` 内部 `createModel` 读盘配置）与 batch 相关子流程共 4 次 `[llm-fetch] REQUEST`。即"回放 0 token"目前只对 agent 主轮成立，与 §1.5 的 review/intro/quizEval override 缺口同类。doc 里 "keyless refresh" 应读作"不新增真机轮次"，不是"绝对 0 出站"。已在 AGENTS.md 的 realMode 表下显式标注该缺口。

**后续修复（仍在 P0 范围内，未动 P1/P2）**：
- `5d2061c`：补测流式入口时发现 `runCaseStreaming` 的 refresh 写盘没保留既有 `llm_model`（会把 provider 标签改掉）——修成与 `runCase` 同规则，并补流式端到端单测（`refresh-mode.test.ts` 3→4 用例）。
- `0e133d7`：`[record] 不写盘警告`的触发条件与文案抽成纯函数 `shouldWarnNoWrite` / `noWriteWarning`，`runCase` 与 `runCaseStreaming` 两处同规则调用（此前流式入口缺这句警告）；单测 +5（本文件 5→10 用例）。
- P0 单测现共 29 用例（5 文件），聚合全绿；`backend:manifest`（2227/0）与 `backend:slow`（886/0）分别验证过；三试点录制 hash 与当前代码一致（`22c13dc7…`），另有 `08-create-physics-node` 同基线 fresh——全库其余 62 份录制仍过期，待 refresh/record 流程或 P1-5 处理。
- **死代码发现**：`runCaseStreaming`（流式入口）目前**没有生产调用方**（`cli.ts` 实际调 `runCase`；全库仅 `refresh-mode.test.ts` 在用它）。P0 对它做的两处修复（refresh 保留 `llm_model`、不写盘警告）无害且有测试覆盖；删或复用它属于清理决策，留待 P1 时定。
- **双 hash 形状确认**：实测 run1=`22c13dc7…`（与全部 fresh 录制一致，即录制存的是 run1 形状）vs run2-learning=`0ec1fdeb…`（不同工具集+system，走 `guided-learning-hash.test.ts` 双基线独立守护）。P1-5 拆 sidecar 时钉 run1 形状即可，run2 锁不动，两者不可混用。
- **P0-2 live-fire**：经真实 helper（`runRealCaseAndSaveOnPass`，refresh 回放）跑故意失败的断言，测试按设计变红且错误原样上抛；`02` 录制 mtime 跑前后一致——断言失败不写盘，端到端成立（临时测试已删）。
- **生成器模板验证**：实际跑 `generate-real-tests.ts`，`20` 的产出与手迁版本逐行一致（仅差一行注释）——模板正确；但 `40/41` 等手改过的用例会被模板**覆盖掉定制断言**，故全量重生成不可行，`逐批切`（手工迁移）是唯一安全路线。
- **模式枚举审计**（新增模式的必查项）：全库 203 处 `realMode`/`TEST_REAL_MODE` 引用过完——做分支判断的 6 处全部覆盖 refresh（`resolveStepModel`/`shouldPersistRecording` switch 穷举、`resolveEffectiveConcurrency` 显式含、`learning-plan` 已修、`m6` 仅真机模式加断言、`85` 非 force-real 即 skip）；其余皆为透传。结论：refresh 在全库无遗漏分支；以后新增 realMode 同样要走一遍这个审计。
- **录制↔用例双向映射**（P1 rollout 用）：66 份录制 vs 81 个 real 测试——`51/52/53-multistep-*` 的录制是孤儿（测试文件早删，M13 log 已定性"陈旧无害"，本次不动）；18 个无录制的测试中 17 个是本就不走框架的探针（cancel/v1~v5c/skill-routing/m0 等）+ `85-learn-plan-prebuild`（自声明只跑 force-real）。即 P1-5 范围内真正"有录制待刷"的就是那 62 份 stale。

---

---

## 6. 执行记录：P1 已落地（三试点 02 / 20 / 93）

- **P1-5 hash 拆 sidecar**：新增 `_runner/header-sidecar.ts`（`computeHeaderHash` 工具名+inputSchema、`computePromptTextHash` system 全文、`buildToolSchemaSidecar`、`verifyHeaderSidecars` 精确比对 + diff 摘要、`exportHeaderSidecars`、`HeaderDriftError`）。`computeCurrentPromptHash` 改调 `computeCurrentHeader`（字节一致，guided-learning 双基线 + order 金标全绿）。`resolveStepModel` 回放判定只看 `header_hash`（老录制无字段回退整 hash）。回放后 mixed/only-cached 校验 sidecar，不一致即抛；refresh 跳过校验、写回三 hash + sidecar。sidecar 落 `test-cases/{caseId}/system-prompt.expected.md` + `tool-schemas.expected.json`（`.gitattributes` 已锁 md/json 为 LF，无需改动）。
  - 验证（全 keyless）：prompt 文案改 → 回放照跑 + HeaderDriftError 指到行；inputSchema 加参 → header 变 → only-cached skip；description 改 → header 不变、回放照跑 + sidecar 红（有意脆弱）。
- **P1-6 strict 契约**：新增 `_runner/replay-divergence.ts`（`checkReplayDivergence` 纯函数 + `ReplayDivergenceError`）+ `strictToolResults` 开关（`runCase`→`runRealCase(AndSaveOnPass)`→三试点 opt-in）。strict 只对"同工具执行结果不一致"抛；个数/名/参走 warn。
  - **与文档的差异（实证后修正）**：原文要补 callId 抓 orphan——实测 mock 回放 toolCallId 是合成的（`tool-${i}`），按 ID 配对不可行；且旧录制 response/results 在文件层面就错位（93 round0 call=activate_skill 而 results=get_node：录制器把 outer/inner 调用混进同一序列的老 bug，P2-10 根因之一）。回放调用身份由 mock 固定，真 orphan 不可能出现；strict 收窄到 outcomes 后 20/93 回放绿、真分歧（录制 success→回放 guard 拒绝）照抛。
  - **根因实锤**：strict 初版在集成测试里"Missing expected rejection"——`onStepResult` 跑在 AI SDK `streamText` 的 onStepFinish 管线内，回调抛错被下游吞掉（warn 能出来、throw 出不来）。修法：`makeDivergenceChecker` 回收 + 流收尾重抛（直接穿透则无残留），两条 run 路径同规则；集成测试 keyless 复现（手写错位录制）现绿。
- **P1-7 终态声明**：新增 `_runner/workspace-expectation.ts`（`assertFinalWorkspace`：present/presentGlobs/absent/absentGlobs/identical/ignoreGlobs + 未声明即红）并经 `_helpers` 透出；三试点各写终态声明（完整树 + 核心 node.json byte-identical）。另修一经典坑：注释示例里的 `nodes/*/node.json` 含 `*/` 会提前终结块注释致 tsc 暴雷（esbuild 却照跑）——示例改写法；全库 tsc 即最准检测器。
- 三试点 only-cached 全绿（含 strict + workspace）；`npm run build` 绿。

## 末. 关键文件：行号索引

- 本工程：`packages/backend/src/test-cases/_runner/recording-model.ts:12-16（RealMode）/27-46（Round/Step/RecordedResponses）/66-177（recorder）/207-219（hash 本体）/231-249（I/O）`；`run-case.ts:284-322（resolveStepModel）/328-410（双 hash 组装）/416-450（trySaveRecording）/560-576·819-834（divergence warn）/696-698·953-955（写盘点）/808-865（三 override 缺口）`；`test-real/_helpers.ts:15-62（resolveRealLLMConfig/runRealCase）/89-188（模糊断言）`；`agents/guided-learning-hash.test.ts:57/78（双基线）`；`run-tests.ts:222-225（TEST_REAL_MODE 注入）`。
- harness：`packages/test-support/llm-replay/README.md:68（fixture 语义）/72（父子绑定）/78（override）`；`packages/test-support/session-snapshot/README.md:71（世代语法）/81（record/replay/refresh）/85（pin/sidecar）`；`docs/testing.md:14（snapshot tier）/23-25（with-key 政策）/29（只 mock 边界）/33-35（验世界）`；`snapshots/AGENTS.md:7（世代选择）/9（历史声明）/11（归一化不动点）/15（workspace.final）`；`vitest.snapshot.config.ts:29-37（record 才读 key）/62-65（replay 并行、record/refresh 串行）`；`vitest.e2e.config.ts:50-60（超时/重试/并发）`；`snapshots/session/headless.snapshot.ts:713-765（verifyHeaders）/1006-1198（replay/record/refresh 主循环）`；`snapshots/session/text-turn/{snapshot.yml,session.jsonl,system-prompt.expected.md,tool-schemas.expected.json}`。
