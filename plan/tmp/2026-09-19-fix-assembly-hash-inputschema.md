# S1 实现级详细设计：`assembly-hash.ts` 的 tools 投影 schema 盲区修复

> 任务来源：`plan/tmp/2026-09-19-m13-leftover-todos.md` §4（T13）；
> 排期条目：`docs/全面skill化/6. 现状以及todo.md` 的 S1 行与 §M1 偏差第 49 行；缺陷记录：`docs/全面skill化/6. 大动作阶段/M13-html-authoring详细设计.md` §1.6 缺陷 1。
> 性质：**只写设计，不动任何源码**。执行人按本文第 3–5 章落地。
> 约束：纯 ESM；不改提示词一字；不增删工具；不动传输层；**不触发任何 LLM 重录**。

---

## 1. 背景与目标

### 1.1 现象

`hashAssembly`（M1 测量 plumbing）对 `(system, tools, messages)` 三元组各算一个 sha256，写进 trace 的
`assembly_system_hash / assembly_tools_hash / assembly_prefix_hash`。它是所有"装配字节有没有变"结论的
**机器判据**（M6/M9/M11/M13 都对它下注）。

但 tools 这一路**完全覆盖不到参数 schema**：只覆盖工具名 + description。同一组工具，只要名字与 description
不变，把某个工具的参数字段改掉（增字段、改类型、改必填、改属性描述），`toolsHash` 纹丝不动。

### 1.2 根因（一句话）

`packages/backend/src/agents/assembly-hash.ts:55` 读的是 `def?.parameters`，而全项目工具定义的字段名是
`inputSchema`（`packages/backend/src/agents/tools/types.ts:23` 的 `AgentToolDef.inputSchema`，41 处使用、
0 处 `parameters`）⇒ 生产环境下 `stableStringify(undefined)` 恒得字符串 `"null"`，schema 从未进入 hash。

### 1.3 为什么必须修

1. **测量地基不可信**：三元组是金丝雀判据。schema 漂移逃过 `toolsHash`，等于"改了发送字节却报告字节没变"，
   直接动摇 M1 之后所有阶段的回归结论。
2. **自相矛盾**：`packages/backend/src/agents/tools/skill-assembly-order.test.ts:6-7` 的注释声称
   "锁描述/schema 漂移"，实际 schema 从未进 hash——文档承诺与代码事实不符。
3. **恰好是最需要监控的一类变更**：本仓近两个月的高频改动正是 schema（`update_node` 加
   `switch_display_page`、`merge_nodes` 加 `keep_pages`、`html_filename` 改描述等）。这类变更目前
   **没有任何 assembly 层门抓得到**（`computePromptHash` 能抓，但那是录制 hash，用途不同，见 §2.4）。

### 1.4 目标（可验收）

- 改 `assembly-hash.ts` 的 tools 投影，使其读 `inputSchema`。
- 单元测试增加"改 `inputSchema` ⇒ `toolsHash` 变"的用例（TDD 先红后绿）。
- 回锚并重 bake 全部受影响 golden，且不与既有金标静默并存。
- 明确声明：新 trace 的 `assembly_tools_hash`/`assembly_prefix_hash` 与历史断档；`systemHash` 不变；
  **录制 `prompt_hash` 不受影响，无需重录**。

---

## 2. 现状取证

### 2.1 源码级证据

| 证据 | 位置 | 事实 |
|---|---|---|
| 投影读错字段 | `packages/backend/src/agents/assembly-hash.ts:55` | ``return `${k}\u0000${description}\u0000${stableStringify(def?.parameters)}`;`` |
| 类型定义字段名 | `packages/backend/src/agents/tools/types.ts:21-25` | `inputSchema: unknown`（`AgentToolDef`）；无 `parameters` |
| 全项目字段使用 | 41 处 `inputSchema`、0 处 `parameters`（见 `tools/map-tools.ts`、`tools/learning-tools.ts`、`tools/html-tools.ts`、`tools/profile-tools.ts`、`tools/quiz-tools.ts`、`tools/meta-tools.ts`、`tools/bridge-tools.ts`、`tools/ask-user-tool.ts`、`tools/skill-authoring-tools.ts`、`skills/activate-skill-tool.ts`、`orchestrator/*-tools.ts`、`sub-agent/*`） | 生产不存在 `parameters` 字段 |
| 自相矛盾注释 | `tools/skill-assembly-order.test.ts:7` | "锁描述/schema 漂移"（当时即不成立） |
| 文件头投影声明 | `assembly-hash.ts:5` | "tools 只取 `{description, parameters}`"（与代码一致、与类型不符） |
| 缺陷已登记 | `docs/全面skill化/6. 现状以及todo.md:49`、`docs/全面skill化/6. 大动作阶段/M13-html-authoring详细设计.md:329-343` | 判定为"真 bug" |

### 2.2 行为推导（为什么恰好恒为 `"null"`）

`stableStringify`（`assembly-hash.ts:33-39`）对 `undefined` 走到首行：
`JSON.stringify(undefined)` 返回 `undefined`，`?? "null"` 得字符串 `"null"`。
因此每个工具行实际为 `` `${key}\u0000${description}\u0000null` ``。

**副作用（重要）**：单元测试 `assembly-hash.test.ts` 的夹具用的是 `parameters`，所以在**单测里** schema 曾
"生效"（`TOOLS_REV` 的 `parameters: {type:"object"}` 进了 hash），但**生产里**同一份代码却总读 `undefined`。
单测绿是"夹具与投影自洽"，不代表生产被覆盖——这正是该 bug 长期未被发现的原因。

### 2.3 受影响测试 / golden 清单

| 文件 | 受影响内容 | 处理 |
|---|---|---|
| `packages/backend/src/agents/assembly-hash.test.ts` | `TOOLS_REV`(`:8-11`)、内联夹具(`:47-48`、`:65-77`)、`GOLDEN`(`:19-23`)、O5 金标用例(`:79-81`) | 夹具字段改 `inputSchema`；`GOLDEN` 重 bake；新增 schema 敏感性用例 |
| `packages/backend/src/agents/tools/skill-assembly-order.test.ts` | `GOLDEN_TRIPLES`(`:165-175`，9 个形状) | 全部重 bake（`M9_DUMP_ORDER=1`）；更新 `:151-163` 与 `:7` 注释 |
| `packages/backend/src/agents/skills/skill-assembly-canary.test.ts` | `GOLDEN`(`:205-209`，batch/learning/recap) | 全部重 bake（`M9_DUMP_GOLDEN=1`）；更新 `:193-203` 注释里的交叉引用 hash |
| `plan/tmp/m9-order-triples.json` | 已入库的 dump 工件，9 个形状三元组 | 随 `M9_DUMP_ORDER=1` 重生成，与 `GOLDEN_TRIPLES` 保持一致 |
| `plan/tmp/m9-canary-{batch,learning,recap}.json` | 已入库的 dump 工件 | 随 `M9_DUMP_GOLDEN=1` 重生成（可选但建议，保持工件与 bake 值一致） |

### 2.4 不受影响清单（逐条论证）

| 对象 | 结论 | 论证 |
|---|---|---|
| 录制 `prompt_hash` / `recorded-responses.json` | **完全不受影响** | 录制 hash 由 `packages/backend/src/test-cases/_runner/recording-model.ts:207-219` 的 `computePromptHash` 计算，输入是 `{systemPrompt, tools:[{name, schema: inputSchema}], guardConfig, loopBreakerConfig}`，**它本来就且一直是读 `inputSchema`**，不调用 `hashAssembly`。`run-case.ts:375/416` 也只调它。 |
| `m6-infra-harness.test.ts` | 不受影响（无绝对金标） | 该文件比较 OFF/ON 的 hash 序列（`:288-298`、`:360-389`）与文件源/TS registry 三元组（`:432-451`），两侧同进程、同投影，一致变化；无 `GOLDEN` 常量。 |
| `chat-service-assembly.test.ts` | 不受影响 | 只断言两次调用 `assemblyHash` 相等、`systemHash === sha256("SYSTEM-V1")`、长度 64、空工具集与 `hashAssembly({tools:undefined})` 相等（`:53-57`、`:73-74`），无 toolsHash 绝对金标。 |
| `usage-cache-flow.test.ts` | 不受影响 | 只断言 `assembly_*_hash` 为长度 64 的 string（`:64-67`）。 |
| `guided-learning-hash.test.ts` | 不受影响 | 用 `computeCurrentPromptHash`/`computeCurrentLearningPromptHash`（即 `computePromptHash`），与 `assembly-hash.ts` 无关。 |
| `tool-order-snapshot.test.ts` | 不受影响 | 只断言 `Object.keys` 顺序。 |
| `b4-isolation-review.test.ts`、`sub-agent/usage-capture.test.ts` | 不受影响 | 前者直接 `JSON.stringify(inputSchema)` 比较；后者只断言字段存在。 |
| `cache-hit-*` 系列测试 | 不受影响 | 用硬编码字符串 `"bb"`/`"p1"`，不调用 `hashAssembly`。 |
| `plan/tmp/m6-baseline.json` | 不含绝对 hash | 只有 `hitRate`/`prefixStableRate` 等比率，无三元组常量。 |

---

## 3. 改动清单

> 所有行号以本文写作时的工作树（`git status` 干净）为准；执行时以实际为准。

### 3.1 `packages/backend/src/agents/assembly-hash.ts`（唯一生产代码改动）

**改动点：`:55` 的 `def?.parameters` → `def?.inputSchema`。**

改动前（`:50-57`）：

```ts
  // tools：按 key 排序 + 只投影可发送稳定子集。
  const tools = input.tools ?? {};
  const toolKeys = Object.keys(tools).sort();
  const toolLines = toolKeys.map((k) => {
    const def = (tools as Record<string, unknown>)[k] as Record<string, unknown> | undefined;
    const description = typeof def?.description === "string" ? (def.description as string) : "";
    return `${k}\u0000${description}\u0000${stableStringify(def?.parameters)}`;
  });
  const toolsHash = sha256Hex(toolLines.join("\n"));
```

改动后（仅替换字段名，其余一字不动）：

```ts
  // tools：按 key 排序 + 只投影可发送稳定子集。
  const tools = input.tools ?? {};
  const toolKeys = Object.keys(tools).sort();
  const toolLines = toolKeys.map((k) => {
    const def = (tools as Record<string, unknown>)[k] as Record<string, unknown> | undefined;
    const description = typeof def?.description === "string" ? (def.description as string) : "";
    return `${k}\u0000${description}\u0000${stableStringify(def?.inputSchema)}`;
  });
  const toolsHash = sha256Hex(toolLines.join("\n"));
```

**同步改文件头注释 `:5`**：

- 改前：`白名单投影：messages 只取 {role, content}（丢弃 ts 等落盘字段）；tools 只取 {description, parameters}。`
- 改后：`白名单投影：messages 只取 {role, content}（丢弃 ts 等落盘字段）；tools 只取 {description, inputSchema}。`

**新增一段断档声明注释**（追加到 `:5` 那段之后，或替换 `:5` 那句）：

> 2026-09-19（S1/T13）：tools 投影由 `parameters` 改为 `inputSchema`。此前生产恒得 `"null"`，
> schema 从未进入 `toolsHash`；修复后同一装配的 `toolsHash`/`prefixHash` 与历史 trace 断档
> （`systemHash` 不变）。跨本次提交前后的 `assembly_tools_hash`/`assembly_prefix_hash` 不可直接比较。

**不改**：NUL 分隔符（`\u0000`）、行连接符（`\n`）、`prefixHash` 的 `|` 连接、`stableStringify` 算法、
messages/system 投影、`sha256Hex`。

### 3.2 是否兼容读取 `def?.inputSchema ?? def?.parameters`：不采用

| 维度 | 只读 `inputSchema`（推荐） | 兼容读取 `?? parameters` |
|---|---|---|
| 与类型定义一致 | 一致（`AgentToolDef.inputSchema`） | `parameters` 不在类型里，需再 cast，引入隐式行为 |
| 生产有效性 | 41/41 生效 | 回退分支在生产**永不命中**=死代码 |
| 对历史 hash 断档 | 无法避免（见下） | **同样无法避免**：历史值本就"不含 schema"，只要开始含 schema 就变 |
| 对单测夹具 | 强制夹具改成真实字段（正是修复目的） | 可让旧夹具不改，但掩盖"单测与生产不一致"这一根因 |
| 项目红线 | 符合"显式边界优于隐式行为""不引入死代码" | 违反 |

**结论：只读 `def?.inputSchema`，不保留 `parameters` 回退。**
注意——兼容读取**不能**解决历史 hash 断档问题：无论如何，只要投影开始纳入 schema，新 hash 就会变；
`?? parameters` 唯一的作用是让 `assembly-hash.test.ts` 的旧夹具不改，这恰恰掩盖了根因，必须放弃。

### 3.3 单元测试夹具同步（`assembly-hash.test.ts`）

1. `TOOLS_REV`（`:8-11`）两处 `parameters:` → `inputSchema:`：
   ```ts
   const TOOLS_REV = {
     b: { description: "B", inputSchema: { type: "object" }, execute: () => {} },
     a: { description: "A", inputSchema: { type: "object" }, execute: () => {} },
   };
   ```
2. 内联夹具（`:47-48`、`:67-75`）同样把 `parameters` 改成 `inputSchema`。
3. 用例名 `:65` 由 `TC3: parameters 不同 key 序 toolsHash 不变` 改为
   `TC3: inputSchema 不同 key 序 toolsHash 不变`（断言不变：`stableStringify` 会排序 key，故相等）。
4. `GOLDEN`（`:19-23`）重 bake：`systemHash` 不变（`SYS` 未动），`toolsHash`/`prefixHash` 变。
   重 bake 方法见 §3.5。
5. `execute` 函数保留（继续证明函数值被跳过）。

### 3.4 golden 重 bake 顺序（强约束：先改代码，再重 bake）

顺序不可颠倒，否则会把"旧投影下的值"误 bake：

1. 先改 `assembly-hash.ts`（§3.1）。
2. 再改 `assembly-hash.test.ts` 夹具（§3.3），跑该文件，从 `assert.deepEqual` 失败信息里取 actual 回填 `GOLDEN`。
3. 重 bake `skill-assembly-order.test.ts`：`M9_DUMP_ORDER=1` dump 9 个形状 → 回填 `GOLDEN_TRIPLES`。
4. 重 bake `skill-assembly-canary.test.ts`：`M9_DUMP_GOLDEN=1` dump 3 条 → 回填 `GOLDEN`。
5. 交叉自洽校验（必须过，否则说明装配路径分叉）：
   - canary `batch` 的首步 toolsHash == order 锁 `S1`/`S4` 的 toolsHash；
   - canary `batch` 的 runN toolsHash == order 锁 `S5`；
   - canary `learning` 的 runN toolsHash == order 锁 `S3`；
   - canary `recap` 的 runN toolsHash == order 锁 `S0`/`S7`。
6. 运行完整 backend mock（见 §5），确认无其它隐式依赖。
7. 更新 `skill-assembly-order.test.ts:7`（"锁描述/schema 漂移"此时才成立，可补一句"2026-09-19 S1 起生效"）
   与 `skill-assembly-canary.test.ts:193-203` 注释中的具体 hash（现有注释里的 `2f7c163b…`/`0235337b…`
   等**在本次修复前就已与 GOLDEN 不一致**，属既存笔误，顺手改正为 bake 后的真实值或改为非具体表述）。

### 3.5 具体重 bake 命令（Node v20.19.1，cwd 必须为 `packages/backend`）

> cwd 关键：dump 路径由 `path.join(process.cwd(), "..", "..", "plan", "tmp", ...)` 解析，只有
> cwd = `packages/backend` 才落到仓库根的 `plan/tmp/`。

```bash
# 0) 锁定合规 Node
N20="$LOCALAPPDATA/nvm/v20.19.1/node.exe"
"$N20" --version   # 必须 v20.19.1

# 1) order 锁：dump 9 形状（此模式 return 早退，不做断言）
M9_DUMP_ORDER=1 "$N20" --import tsx --test src/agents/tools/skill-assembly-order.test.ts

# 2) canary：dump 3 条证据
M9_DUMP_GOLDEN=1 "$N20" --import tsx --test src/agents/skills/skill-assembly-canary.test.ts

# 3) 单元 hash 金标：跑一次，从失败信息取 actual 回填（无 dump 开关）
"$N20" --import tsx --test src/agents/assembly-hash.test.ts
```

PowerShell 等价：

```powershell
$n20 = "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe"
$env:M9_DUMP_ORDER="1"
& $n20 --import tsx --test src/agents/tools/skill-assembly-order.test.ts
Remove-Item Env:\M9_DUMP_ORDER
$env:M9_DUMP_GOLDEN="1"
& $n20 --import tsx --test src/agents/skills/skill-assembly-canary.test.ts
Remove-Item Env:\M9_DUMP_GOLDEN
& $n20 --import tsx --test src/agents/assembly-hash.test.ts
```

dump 完成后：
- `plan/tmp/m9-order-triples.json` 已被重写为 9 形状新值 → 抄进 `GOLDEN_TRIPLES`；
- `plan/tmp/m9-canary-{batch,learning,recap}.json` 已被重写 → 抄进 canary `GOLDEN`。

---

## 4. 测试设计（TDD）

### 4.1 先写的失败用例（`assembly-hash.test.ts` 新增）

在现有 `describe` 内新增（当前代码读 `parameters`，以下用例**必红**，证明 bug）：

```ts
it("TC3b: 同名同描述、仅 inputSchema 改字段 ⇒ toolsHash 变（S1/T13 复现）", () => {
  const before = {
    t: { description: "同一描述", inputSchema: { type: "object", properties: { a: { type: "string" } } } },
  };
  const after = {
    t: { description: "同一描述", inputSchema: { type: "object", properties: { a: { type: "number" } } } },
  };
  const h1 = hashAssembly({ system: SYS, tools: before, messages: MSGS });
  const h2 = hashAssembly({ system: SYS, tools: after, messages: MSGS });
  assert.notEqual(h1.toolsHash, h2.toolsHash, "inputSchema 变更必须改变 toolsHash");
  assert.notEqual(h1.prefixHash, h2.prefixHash, "prefixHash 随 toolsHash 变");
  assert.equal(h1.systemHash, h2.systemHash, "system 未动，systemHash 不变");
});

it("TC3c: 仅 inputSchema 内的属性 description 改一字 ⇒ toolsHash 变", () => {
  const before = {
    t: { description: "D", inputSchema: { type: "object", properties: { a: { type: "string", description: "旧" } } } },
  };
  const after = {
    t: { description: "D", inputSchema: { type: "object", properties: { a: { type: "string", description: "新" } } } },
  };
  assert.notEqual(
    hashAssembly({ system: SYS, tools: before, messages: MSGS }).toolsHash,
    hashAssembly({ system: SYS, tools: after, messages: MSGS }).toolsHash,
  );
});
```

同时新增一条**反向锁**（保证投影边界没有被顺手放宽，避免把 `execute`/元数据误纳入）：

```ts
it("TC3d: 仅改 execute/readOnly/silent/mapDirty 等非投影字段 ⇒ toolsHash 不变", () => {
  const base = {
    t: { description: "D", inputSchema: { type: "object" }, execute: () => {} },
  };
  const meta = {
    t: { description: "D", inputSchema: { type: "object" }, execute: async () => ({ success: true }), readOnly: true, silent: true, mapDirty: true },
  };
  assert.equal(
    hashAssembly({ system: SYS, tools: base, messages: MSGS }).toolsHash,
    hashAssembly({ system: SYS, tools: meta, messages: MSGS }).toolsHash,
  );
});
```

### 4.2 断言点清单

| 用例 | 断言 | 期望 |
|---|---|---|
| TC3b | `toolsHash` 前≠后；`prefixHash` 前≠后；`systemHash` 前=后 | schema 敏感 |
| TC3c | 嵌套属性 description 改动 ⇒ `toolsHash` 变 | 嵌套敏感 |
| TC3d | 仅 execute/readOnly/silent/mapDirty 改动 ⇒ `toolsHash` 不变 | 投影边界 |
| 既有 TC3（key 序） | `inputSchema` 不同 key 序 ⇒ `toolsHash` 不变 | 排序稳定 |
| 既有 O5 | 新 `GOLDEN` 逐字段相等 | 金标回锚 |
| 既有 NUL 检查 | 源文件仍不含裸 NUL 字节 | 分隔符不动 |
| order 锁 9 形状 | key 序相等 + 新 `GOLDEN_TRIPLES` 相等 | 全形状回锚 |
| canary 3 条 | system/tools 序列、首步三元组、key 序、激活序等逐项相等 | 全 turn 回锚 |

### 4.3 TDD 时序

1. 只加 TC3b/TC3c/TC3d，不动夹具与代码 → 跑 `assembly-hash.test.ts` → TC3b/TC3c **红**，TC3d 红或绿
   （当前读 `parameters`，TC3d 两侧都 `"null"` → 绿；修复后仍绿，作为边界锁）。
2. 改 `assembly-hash.ts` 投影（§3.1）→ TC3b/TC3c 转绿。
3. 迁移夹具字段（§3.3）→ 旧 TC3 key 序用例仍有意义地绿。
4. 重 bake 三处 golden（§3.4/§3.5）→ O5/order/canary 全绿。
5. 全量 backend mock 回归（§5）。

---

## 5. 验证步骤（Node v20.19.1）

### 5.1 环境锁定

```bash
N20="$LOCALAPPDATA/nvm/v20.19.1/node.exe"
"$N20" --version   # 必须 v20.19.1
```

### 5.2 编译

只改 backend，按依赖顺序至少编 backend（shared 未动，可选全量）：

```bash
"$LOCALAPPDATA/nvm/v20.19.1/npm.cmd" run build -w @knowledge-world/backend
# 若走"修改较大"口径，可全量：
# npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend && npm run build -w @knowledge-world/frontend
```

### 5.3 测试（注意 smoke 的覆盖盲区）

**关键**：`smoke` = `backend:manifest`（清单子集）。`assembly-hash.test.ts`、`m6-infra-harness.test.ts`、
`usage-cache-flow.test.ts`、`chat-service-assembly.test.ts` **不在** `scripts/smoke.manifest.json` 内
（`skill-assembly-order.test.ts`、`skill-assembly-canary.test.ts`、`guided-learning-hash.test.ts` 在）。

因此至少跑两条：

```bash
# A) 全 backend mock：覆盖 assembly-hash.test.ts + m6 harness + 两处 golden + 全部受影响文件
"$N20" scripts/test.mjs backend

# B) 提交门禁 smoke：覆盖 manifest 内两处 golden + 跨包（frontend/electron/audit）
"$N20" scripts/test.mjs smoke
```

若时间紧，可退化为 `backend:slow`（补 manifest 盲区）+ `smoke`：

```bash
"$N20" scripts/test.mjs backend:slow   # 含 assembly-hash/m6-harness/usage-cache-flow/chat-service-assembly
"$N20" scripts/test.mjs smoke          # 含 skill-assembly-order/skill-assembly-canary
```

### 5.4 明确不需要跑

- **不跑** `test:real` / `test:real:record`：本改动不触发录制失效（§2.4），无真实 LLM 调用。
- 不跑 `release` / `packaged-e2e`：未触碰打包相关文件（对照 `AGENTS.md` 的打包清单，本次只改
  `agents/assembly-hash.ts` 与其测试，不在清单内）。

---

## 6. 回滚方案

改动是"小切片、纯 backend"：

1. `git revert <S1 commit>`（或手工把 `assembly-hash.ts:55` 的 `inputSchema` 改回 `parameters`，
   并把三处 golden/夹具一并恢复）。
2. 重跑 `node scripts/test.mjs backend`（用合规 Node）确认回到修复前全绿。
3. 已落盘的历史 trace 无需迁移：旧代码继续按 schema 盲区口径读新 trace（会得到不同 hash，但代码不依赖
   绝对 hash，只做相对比较）。回滚时间为分钟级。

风险：回滚会把 schema 漂移重新变成测量盲区——仅在修复本身引发不可接受回归时使用。

---

## 7. 风险与已知影响

### 7.1 历史 trace 的 hash 断档（本设计的主要后果，必须知情）

- **断档定义**：设提交为 C。C 之前的所有 `assembly_tools_hash`/`assembly_prefix_hash` 为 v1（schema 盲），
  C 之后为 v2（schema 感知）。同一逻辑装配在 C 前后得到不同 hash。
- **定量**：生产装配恒有工具（BASE 21 件起）⇒ **所有含工具的新 trace 的 toolsHash 与 prefixHash 都变**。
  唯一例外是空工具集（`tools` 为 `undefined`/`{}`）：`stableStringify(undefined)` 前后都是 `"null"`，
  toolsHash 不变——但生产/测试主路径都有工具，可忽略。`systemHash` **完全不变**（system 投影未动）。
- **消费方影响定界**：
  - `scripts/cache-hit-report.mjs` 的 `prefixStableRate`：跨 C 的相邻 trace 对会被判"不稳定"，
    受影响对数 **≤ 每用户 trace 序列 1 对**（断档只发生一次），量级可忽略。
  - `packages/backend/src/services/cache-hit-aggregate.ts`（按 `assembly_prefix_hash` 分组）：
    跨 C 的同 turn 分组可能被拆开，同样只在断档点、最多一次。
  - 测试：仅 §2.3 表列的 golden 需要回锚，已全部覆盖。
  - **无任何服务端逻辑以 hash 的绝对取值做判断**（hash 只作相等/分组用）。
- **缓解取舍**：不引入"双写 v1+v2 字段"。双写要新字段、要消费方改造、要为 v1 维护死投影，成本远超收益；
  断档本就是"修复盲区"的必然代价。**接受断档，用 §3.1 的文件头注释显式声明。**

### 7.2 序列化敏感度（新引入的敏感性）

- `inputSchema` 有两种运行时形态，均被 `stableStringify` 稳定处理（已实测）：
  - `jsonSchema({...})`（`ai`）与 `zodSchema(z...)`（`ai`）都返回 `{_type, jsonSchema, validate}`，
    投影实际纳入 `jsonSchema` 字段（含 property `description`），`validate` 函数被跳过；两次构造
    投影串相等（确定性已验证）。
  - 少数工具直接把裸 Zod 对象当 `inputSchema`（如 `orchestrator/orchestration-tools.ts:110` 的
    `z.object({})`）：投影会纳入 Zod 的 `_def` 内部结构。**同进程/同 zod 版本内确定**，
    但对 zod 版本升级敏感——即"升级 zod 但工具语义未变"也会让 toolsHash 变。这是可接受的
    （宁可过敏也不可失明），但需在实施时知晓。
- 结论：投影反映的是"我们交给 AI SDK 的 schema 对象"，与"实际发送的 schema 字节"同源；这是正确方向。

### 7.3 `stableStringify` 无循环 guard

`stableStringify` 无 cycle guard（M1 已声明取舍：发送侧数据无循环）。`jsonSchema`/`zodSchema` 产物无循环，
实测不抛错。**验证兜底**：§5.3 的全量 backend mock 会遍历 planner/orchestrator/sub-agent 的 schema 形状
（`planner-turn.test.ts`、`runner.test.ts`、`orchestration-tools.test.ts` 等），若某个 schema 触发异常或
不稳定，可被 `backend` 套件暴露。实施后若发现某 schema 不可稳定序列化，回退方案是把该 schema 类型一并记录到
设计文档再单独处理，**不得**因此把投影改回 `parameters`。

### 7.4 与既有"重录待办"的关系（重要边界）

- 仓库当前存在一份**与 S1 无关**的重录待办：`plan/tmp/2026-09-19-binding-drift-leftovers.md` §1，
  原因是 2026-09-19 的 `update_node`/`merge_nodes` inputSchema 变更使 `computePromptHash` 变了。
- **S1 既不新增也不消除**那份待办：S1 不碰 `computePromptHash`，不碰任何 tool 定义。
- 结论：**S1 自身不需要 LLM 重录；`only-cached` 依旧按原 prompt_hash 命中。**

### 7.5 文档一致性

`docs/全面skill化/4. 基础设施详细设计/M1-测量plumbing详细设计.md:4` 与 `:203` 描述的是旧投影
（`parameters`）。本任务只写设计文档，**不改 docs/**；实施提交时建议由执行人一并把该处改为
`inputSchema`（属文档修订，可与代码同 PR），但这不影响功能。

---

## 8. 不做什么（显式边界）

1. **不动分隔符**：`\u0000`、`\n`、`|` 全部保留；O5 的 NUL 纯文本用例继续有效。
2. **不动 `stableStringify`**：排序规则、函数/`undefined` 跳过逻辑不改。
3. **不动 system / messages 投影**：`systemHash` 必须逐字节不变。
4. **不改任何工具定义**：description、inputSchema、工具集、key 序一律零改动；不新增/删除工具。
5. **不改提示词**：`BASE_SYSTEM_PROMPT`、manifest、协议全部不动。
6. **不改 `computePromptHash` / `run-case.ts`**：录制与 `prompt_hash` 不在射程内。
7. **不改 `cache-hit-report.mjs` / `cache-hit-aggregate.ts`**：消费方逻辑不动，只承接新 hash 值。
8. **不双写、不保留 `parameters` 回退**：见 §3.2。
9. **不触发任何 LLM 调用 / 不重录**。
10. **不碰 frontend / electron / shared / 传输层**。

---

## 9. 执行清单（供下一 session 直接照做）

| # | 步骤 | 产出/判据 |
|---|---|---|
| 1 | 加 TC3b/TC3c/TC3d（§4.1） | 跑 `assembly-hash.test.ts`，TC3b/TC3c 红 |
| 2 | 改 `assembly-hash.ts:55` + 文件头注释（§3.1） | TC3b/TC3c 转绿 |
| 3 | 夹具 `parameters`→`inputSchema`（§3.3 `:8-11`、`:47-48`、`:65-77`） | 旧 TC3 仍有意义地绿 |
| 4 | 重 bake `assembly-hash.test.ts` GOLDEN（§3.5 步 3） | O5 绿 |
| 5 | `M9_DUMP_ORDER=1` 重 bake order 锁（§3.5）+ 更新 `m9-order-triples.json` | 9 形状绿 |
| 6 | `M9_DUMP_GOLDEN=1` 重 bake canary（§3.5）+ 更新 `m9-canary-*.json` | 3 条绿 |
| 7 | 交叉自洽校验（§3.4 步 5） | 四条相等关系成立 |
| 8 | 更新 order/canary 注释里的 hash 与措辞（§3.4 步 7） | 注释与金标一致 |
| 9 | `node scripts/test.mjs backend`（合规 Node） | 全绿 |
| 10 | `node scripts/test.mjs smoke`（合规 Node） | 全绿 |
| 11 | 编译 `@knowledge-world/backend` | 无 TS 错误 |
| 12 | （可选）同步 `M1-测量plumbing详细设计.md:4/:203` 的字段名 | 文档一致 |

> 实施提交前按 `AGENTS.md` 的固定流程（commit → rebase origin → 有变动跑 smoke → amend → push）；
> commit message 末尾带 `[测试:smoke:passed]`。本改动含核心逻辑（hash 语义）变更，
> **提醒用户手动验证** trace 里的 `assembly_tools_hash` 在改 schema 后确实变化。
