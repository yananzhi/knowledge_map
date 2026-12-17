# M4 详细设计：多根 + rank、用户目录、同名覆盖、跨用户隔离、source 标记（2 天，只修管道）

> **实现状态（2026-09-19 核对，以代码为准）：✅ 已实现（commit `683a6a2`）。** 多根 + rank、用户目录、同名覆盖、跨用户隔离、`source` 标记、安全红线全在。
> 与代码不一致：`sameDefinition` 比对 3 字段，而 `ensureRegisteredSkill` 现比 4 字段（含 `toolGroups`）；`registered` 返回整个 registry 名序（含预置内置 Skill）；接线行号已漂移。

> 状态：详细设计。约束：纯 ESM；不改提示词一字；不增删工具；接线语义不动，只加文件源接入点。

---

## 0. 输入与基线（已验证）

- plan §0 金丝雀 + §6 M4 原文：多根 + rank（项目低→用户高，同名高 rank 赢）；复用 `skillBatch.registry` per-turn 隔离；用户 Skill 加 `source` 标记不进选路基线；坏用户文件绝不崩 turn。
- M3 预留入口：`registerFromDirectory(dir, { registry?, onWarn? })` 的 `registry?` 参数即多根复用同一实例的入口；解析/失败清单/扫描规则原样沿用，不另起炉灶。
- 工程基线：`tools/index.ts:182` 外注 registry 可复用；`agent-flow.ts:479-491` `skillShared` per-turn 创建、BATCH→LEARNING→RECAP 注册序固定；
  用户隔离惯例 `dataDir + userId`（`default/` 富用户 10+ 子目录，`u1/` 稀疏用户仅骨架——子目录缺席是常态，fail-open 必须）；
  `types.ts` 全 24 行无 `source` 字段；`loader.ts` 重复名即抛、`copyDef` 浅拷贝、manifest 按注册序渲染；
  `activate-skill-tool.ts` `activated` 闭包实例级、注释明示不得跨会话/跨用户复用。
- 对标：`SkillSource` 七档（借"来源是显式元数据"思想，收敛为三档）；rank 数值小赢 + tie-break（借机制，**方向反转**：对标项目赢，我们用户赢，系 plan §6 要求，注释写死防"对标纠正"）；
  分层覆盖 + "低 rank 保留不上报" warn（三步形态同构）。

---

## 1. 目标与非目标

**目标**：多根同实例注册（项目低 rank→用户高 rank，同名高赢、同 rank 异义抛）；`data/{userId}/skills/` 缺席 fail-open；
跨用户隔离零新机制（复用 per-turn 实例边界）；`source` 标记（渲染不变、report 可区分）；无用户目录时与 M3 逐字节一致。

**非目标**：不做 UI 开关；不做审核治理（Q5 的事）；不改提示词一字（`source` 不得渲染进 manifest 行）；
不增删工具（用户 Skill 不得自带工具加载）；不改传输层；不动 turn 外调用。

---

## 2. 多根注册设计

### 2.1 API：新增 `registerFromDirectories`，`registerFromDirectory` 退为薄包装

precedence 是易错共享知识，收进一个函数，调用方调一次。同步 ESM，少于 120 行。

```ts
export type SkillSource = "ts-builtin" | "project-file" | "user-file";
export interface SkillRoot {
  readonly dir: string;
  readonly source: Extract<SkillSource, "project-file" | "user-file">;  // 注册侧注入，不读文件（防伪造）
  readonly rank?: number;  // 缺席按数组序隐式递增；数值越小越赢
}
export interface RegisterFromDirectoriesResult {
  readonly registered: readonly string[];   // 赢家名表（最终顺序，与 list() 名序一致）
  readonly skipped: readonly { readonly file: string; readonly reason: string }[];
  readonly superseded: readonly { readonly name: string; readonly winnerSource: SkillSource; readonly loserSource: SkillSource }[];
}
export function registerFromDirectories(roots: readonly SkillRoot[], options?: { registry?: SkillRegistry; onWarn?: (m: string) => void })
  : RegisterFromDirectoriesResult;
```

rank 常量：`PROJECT_FILE_RANK = 200`、`USER_FILE_RANK = 100`、`TS_BUILTIN_RANK = 0`（名义最高，见 §6）。
比较器 `a.rank - b.rank || rootOrder - rootOrder || localOrder`，小赢（沿用对标形态）。

### 2.2 同名覆盖语义

| 情形 | 语义 |
|---|---|
| 低/高 rank 三字段逐字节一致 | 高赢（无可见差），`superseded` 记录，不抛错（"复制一份"合法场景不误伤） |
| 三字段任一不一致 | **高赢，低保留不上报**（`skipped` + warn `superseded by higher-rank skill "<name>" from <source>`，不抛错） |
| 同 rank 异义 | **抛错**（文案与 M3/接线侧同构） |
| 同 rank 同值 | 幂等跳过 |
| 坏文件 | 与覆盖正交：先按 M3 口径 skip，坏文件永不赢 |
| 文件 vs 内置三 Skill | 不走上表，走 §6 安全红线（禁止覆盖，只跳过） |

比较字段与 `ensureRegisteredSkill` 完全一致（`version/description/instructions`），不比较 `source`。

新增 `skipped.reason`：`superseded by higher-rank skill "<name>" from <source>` / `protected builtin skill "<name>"` / `root missing or unreadable: <dir>`。

### 2.3 manifest 行序规则（金丝雀敏感点）

1. 内置三 Skill 相对序永恒固定（BATCH→LEARNING→RECAP），文件源不得插入其间。
2. 项目新名 append 到内置后（ASCII 路径序）；用户新名 append 到项目后。
3. 用户覆盖项目同名：**原位替换**（registry 无 update 接口 → 赢家顺序重放实现），行位不动——无用户目录时与 M3 字节一致，有目录时 diff 只体现该行文案变化。
4. `result.registered` 与 `registry.list()` 名序一致（单测互 assert）。

### 2.4 实现骨架

定序（rank+rootOrder）→ 逐根扫描（复用 M3 扫描器，抽不导出 helper 共享）→ 逐文件 `parseSkillMarkdown`（坏即 skip）→
覆盖裁决（`Map<name, {def, source, rank}>` winners，函数内局部变量，禁模块级缓存）→ 按 §2.3 顺序重放注册（`source` 注入后 register；同值在席跳过；同 rank 异义抛）。
`roots` 空数组 → 空结果；同 dir 传两次 → 第二次空操作；任一根缺席 warn 后空集、全缺席不抛。

---

## 3. 用户目录与接线注入

- 路径 `join(dataDir, userId, "skills")`（`path.join` 跨平台）；不复用现有子目录；用户不得自声明 `source`（M3 未知字段忽略天然丢弃）。
- 缺席/不可读 → warn + 空集，turn 其余逻辑零分支变化。遍历安全沿用 M3（紧下一层、`SKILL.md` 大小写敏感、点项跳过、symlink 跟随读失败即 skip；扫描深度恒 1，无遍历风暴面）。
- **接线推荐 A**：`agent-flow.ts:483-502` 处，registry 创建后调一次多根注册（项目根 + 用户根），同源覆盖 manifest 与 `activate_skill` 查表。
  备选 B（`tools/index.ts` 处）否决——双注会双读，应只注一处。`dataDir/userId` 异常视为用户根缺席。
- 调用方必须 try 包裹多根注册：catch warn + 降级为仅内置 registry（**唯一抛错**只发生在文件↔文件同 rank 异义；内置 vs 文件永不抛，只跳过）。

---

## 4. source 标记：三选一决策 A

| 方案 | 结论 |
|---|---|
| A. `types.ts` 加可选字段 `SkillDefinition.source?: SkillSource`（顶层，非 manifest 内） | **采用**：跨 `copyDef` 自动存活（同步改 `copyDef` 一行），单测可断言，Q5 可挂钩 |
| B. 外部 `WeakMap` | **否决**：`copyDef` 每次返回新对象，WeakMap 以身份寻址全丢 |
| C. 注册表包装 decorator | **否决**：一次查询变两次，透传处全换型，复杂度最高 |

字段放顶层理由：`source` 是注册 provenance 不是 manifest 身份（比对三字段不含它）；`buildManifestSection` 只读 `manifest.name/description`，
顶层加字段天然不进选路基线（结构保证）。旧三 TS 常量一字不动，缺席读时默认 `"ts-builtin"`（`sourceOf(def)` helper，不写回不迁移）。
用途：基线脚本按 source 过滤（M1/M6 侧）；warn 文案带 source；可用名单不按 source 重排（重排会动字节，禁止）。

`loader.ts` 唯一改动：`copyDef` 加 source 透传一行（如实声明非零改，但纯加法拷贝）。

---

## 5. 跨用户隔离（构造性证明 + 单测）

- 边界：`skillShared` per-turn 新建→透传 runN→释放，无全局单例、无模块缓存。A 文件只进 A turn 实例，B turn 另建——拿不到引用即不可污染。
- `tools/index.ts:182` 是同一实例透传非拷贝；`ensureRegisteredSkill` 幂等保证双注不互踢。
- `activate_skill` 自动隔离：`activated` 闭包实例级，每 turn 新建，runN 复用同 turn 实例；`reuseActivateTool` 跨 turn 透传即串台——加反例单测文档化禁区（调用方契约，M4 不改）。
- 单测：实例不共享（B.get 无 A 名）/ 引用不共享（`copyDef` 防篡改）/ 交错注册名表独立 / winners Map 函数局部（注释禁模块级缓存）。

---

## 6. 测试用例（`file-source-multiroot.test.ts`，cwd=`packages/backend`）

- **TC-M4-1 同名覆盖**：project `greet`("Project greet.") + user `greet`("User greet.") + `p-only` + `u-only`；
  断言赢家用户文案、`sourceOf === "user-file"`、`skipped` 含 superseded、manifest 一行用户文案；另跑 rank 缺席数组序等价调用。
- **TC-M4-2 rank 方向**：显式对调 rank 赢家翻转（方向只由数值定）；同 rank 异义抛错且原定义不受影响；同 rank 同值不抛单行。
- **TC-M4-3 跨用户隔离**：A 有 `evil-from-a` B 无；断言 B.get undefined、manifest 无该行、篡改 A.get 不影响二次 get、名表独立。
- **TC-M4-4 坏用户目录 fail-open**：缺席根结果 == 纯项目结果（金丝雀单测形态）；坏文件 3 个 skip + `ok` 照常 + warn 计数；registry 可正常渲染。
- **TC-M4-5 安全红线**：用户 `batch/SKILL.md` 异文案 → 被忽略（`protected builtin skill "batch"`）、原定义四维相等、`sourceOf === "ts-builtin"`、manifest 行数不变。

---

## 7. 金丝雀（三重）

1. **结构**：diff 仅多根函数 + 新测试文件（+ `types.ts` 可选字段一行 + `copyDef` 一行）；
   `grep "source" loader.ts` 仅命中 `copyDef`（防泄漏进比对/渲染）。
2. **字节**：无用户目录时多根结果与 M3 单根逐字节相等（TC-M4-4 前半）；`npm test` + smoke 全绿。
3. **录制零漂移**：全绿即证明；另跑"项目根空目录"基线确认空表 `""` 路径一致。

---

## 8. 回滚（小于 15 分钟）

revert 接线注入一处 → 删多根函数段（保留 M3 单根）+ 删新测试 → revert `types.ts` + `copyDef` 一行 → smoke 全绿。
用户目录残留无害（不再被读；M5 前无监听）。

---

## 9. 安全红线：用户 Skill **不能**覆盖内置，永不抛错只跳过

规则：赢家候选名已在席且在席 `sourceOf === "ts-builtin"` → 文件进 `skipped`（`protected builtin skill`）+ warn，原定义不动。
理由：① 选路评估依赖 manifest 一字不差，无审核改路由等于改基线；② 内置描述是指令字节，覆盖即改发送字节，金丝雀作废；
③ M4 是管道阶段，合法用途是新增能力，替换语义留给 Q5；④ 对标可信序（project 赢 user）映射到我们就是 `ts-builtin > user-file > project-file`。
用户 Skill 不得自带工具加载（工具集仍三工厂）；用户 instructions 进 runN 是 Skill 机制定义行为，长度/审核治理是 Q5 范畴。

---

## 10. 执行清单（2 天）与需现场确认清单

| 时段 | 事项 | 产出 |
|---|---|---|
| Day1 上午 | `SkillSource`/`sourceOf` + TC-M4-5 | 标记单测绿 |
| Day1 下午 | `registerFromDirectories` + TC-M4-1/M4-2 | 覆盖单测绿 |
| Day2 上午 | 接线注入 + TC-M4-3/M4-4 | 隔离单测绿 |
| Day2 下午 | 金丝雀三重 + smoke + 评审 | M4 出口达成 |

需现场确认：M3 落盘形态（含 `registry?` 预留）；项目 skills 落点与行尾规则；接线 A/B；测试发现规则与路径层数；遍历用户根的代码有无忽略名单需求；`SkillSource` 字面拼写。
