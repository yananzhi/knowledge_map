# M10 详细设计：用户 Skill 可管理（服务层 + 路由 + Settings 面板）

> **反转声明（2026-10-10，Skill 系统重构 S3）：决策 D5（不做 disabled/enabled 开关）已被反转**——启用开关存 `skills-state.json`（`services/skill-state.ts`），路由新增 E6（`PATCH /api/skills/:userId/:name/enabled`）。本文其余内容仍有效，开关语义以 [`7. Skill系统重构/2-系统设计.md`](../7.%20Skill系统重构/2-系统设计.md) 为准。
> **实现状态（2026-09-19 核对，以代码为准）：✅ 主体已实现。** `services/skills-service.ts` 五方法 CRUD + 七道校验闸、`routes/skills-routes.ts` E1–E5、内置保护、路径逃逸三闸、用户 Skill 不进 ZIP 全在。
> 与代码不一致（以代码为准）：① 上限 = instructions 8000 / description 500（非本文 32000/2000）；② UI 落点已移至独立 `SkillsPanel/`（非设置面板）；③ 新增 Skill ID/展示名分离、`preview*`、`?source=`、skill-author；④ 内置 Skill 由 3 个变 5 个；⑤ 新口径仅给 `title` 时同名自动加后缀而非 409。
> 降级决定：TC-M10-11（鉴权继承 401）不单独测，由 app.ts 全局 cookie guard 保证，见 skills-routes.test.ts 头注（复用 auth harness 成本高于收益）；`scripts/smoke.manifest.json` 路径仍指向旧 `SettingsPanel/`（smoke 快圈漏跑这两条）。

> 归属：`docs/全面skill化/5. 基础设施plan_2.md` §6（M10）、§9（红线）、§12（决策 D5/D6）、§13.3/13.4、§14 第 4/5 条、§16。
> 上游已完成：M3（`agents/skills/file-source.ts` 单根 loader）、M4（多根 + rank + 用户目录 + `source` 标记）、M5（`agents/skills/watcher.ts` 热加载观测）。
> **本切片一行都不重做上述能力**——M10 只补"人怎么读写这些文件"这一层。
>
> **配套文档（互补，非重复）**：[`M10-用户Skill操作与UI设计.md`](M10-用户Skill操作与UI设计.md)
> ——那份管**"用户怎么操作、屏幕上长什么样"**（操作全流程 O1–O8、五个流程时序、600px 编辑器 wireframe、
> 组件拆分、i18n 文案清单、15 个组件测试用例、9 个待拍板决策点）；
> **本文管"数据怎么存取、接口长什么样、安全边界在哪"**。
> 冲突时：**接口与安全以本文为准，UI 呈现以那份为准。**
> 本文 §3.4 只给"数据从哪来"（`skipped` / `superseded` 两个字段的语义），**具体呈现形式以 UI 设计为准**。
>
> 状态：详细设计（研究文档，未写任何实现文件）。标注"已验证"= 已逐行核对源码；"（重建）"= 按既有形状重建、执行时须现场核对。
> 约束：纯 ESM；禁用 `any`；服务层不接 `req`/`reply`；不改提示词一字；不增删 run1/runN 工具集；不动 `CURRENT_DATA_VERSION`；不动传输层。

---

## 0. 基本概念定义（先把这些对应清楚，否则后面读不懂）

> 本节四个定义 + 四个例子。后面所有章节都建立在这四个单位上。

### 0.1 用户 Skill = `data/{userId}/skills/<name>/SKILL.md`

**定义**：用户 Skill 不是数据库记录、不是 config 字段，就是**一个 Markdown 文件**。目录名（`<name>`）与文件内 frontmatter 的 `name` 必须一致且都是 kebab-case。

具体例子（真实形状，`agent-flow.ts:564` 拼路径、`file-source.ts:19,316-319` 定文件名与扫描方式）：

```
userId = "default"
dataDir = "packages/backend/data"

packages/backend/data/default/skills/
└── math-drill/                     ← 目录名 = manifest.name = "math-drill"
    └── SKILL.md                    ← 唯一被扫描的文件名（SKILL_FILE_NAME，大小写敏感）
```

`SKILL.md` 内容（真实形态，结构对齐 `packages/backend/skills/batch/SKILL.md:1-6`）：

```markdown
---
name: math-drill
description: "用户要求做口算限时训练时用。"
version: 1
---
## 口算训练
先出 10 题，每题限时 15 秒。
```

**结论**：M10 的"新建/编辑/删除 Skill"= 对这个文件的**写、读、删**，没有第二处状态。

### 0.2 生效链 = 文件 → registry → system prompt（三跳，中间没有缓存）

**定义**：用户 Skill 影响模型行为，靠的是"turn 起点把文件读进 registry，再把 registry 渲染进 system prompt"。这条链**每 turn 重建**，没有任何跨 turn 缓存。

具体例子（`agent-flow.ts:537`、`:562-597`、`:620-625`）：

```
turn 起点
  │
  ├─1 registry = createSkillRegistry()                      ← agent-flow.ts:537，每 turn 新建
  ├─2 registry.register(BATCH_SKILL/LEARNING_SKILL/RECAP_SKILL)  ← :546-556，内置三连
  ├─3 registerFromDirectories([项目根 rank=200, 用户根 rank=100], { registry })  ← :575-587
  │      └─ 读到 data/default/skills/math-drill/SKILL.md → registry 里多一条 "math-drill"
  └─4 systemPrompt += `\n\n${registry.buildManifestSection()}${SKILL_ACTIVATE_PROTOCOL}`  ← :624
         └─ run1 system 里多一行：`- math-drill: 用户要求做口算限时训练时用。`
```

**结论**：文件改动之所以"下一轮生效"，不是因为有什么失效机制，而是因为**这一轮是重新读的**。M10 的保存接口没有通知/推送动作（见 2.3 图）。

### 0.3 rank = 同名裁决的数字权重（**数值小者赢**，方向与直觉相反）

**定义**：`rank` 只在"两个根里出现同名 Skill"时有意义。`TS_BUILTIN_RANK=0` / `USER_FILE_RANK=100` / `PROJECT_FILE_RANK=200`（`file-source.ts:23-25`），比较时**小赢**。

具体例子（同一个名字 `greet` 在三个来源同时存在）：

```
rank 0   ts-builtin    BATCH/LEARNING/RECAP（代码常量）      ← 文件永远赢不了它（§3.2）
rank 100 user-file     data/default/skills/greet/SKILL.md    ← 用户赢
rank 200 project-file  packages/backend/skills/greet/SKILL.md ← 项目输
```

裁决结果：registry 里 `greet` 的定义 = **用户文件那一份**；项目那一份进 `skipped`，reason 是 `superseded by higher-rank skill "greet" from user-file`（`file-source.ts:219`）。

**结论**：用户覆盖项目 Skill 是**设计内的合法操作**；用户想覆盖内置 Skill 则**永远失败**（`protected builtin skill`，§3.2）。M10 的 UI 必须把这两件事分开呈现，否则用户会以为"我保存成功了为什么没变"。

### 0.4 superseded 三态 ≠ 用户 Skill 三态（**最容易被混为一谈的一对**）

**定义**：
- **`superseded[]`** 是 `registerFromDirectories` 的**每次调用**返回值，只描述"同一次多根扫描内，谁被谁压掉"（`file-source.ts:72-76`、`:216-222`）。它是**函数局部 Map 的副产物**，不留存、不落盘。
- **`source`** 是 `SkillDefinition` 上的**持久标记**（`types.ts:20`、`:27`），值只有 `ts-builtin` / `project-file` / `user-file`。

具体例子（用户根里放一个叫 `batch` 的 Skill）：

```
调用 registerFromDirectories([项目根, 用户根], { registry: 已含三内置 })
   │
   ├─ 扫描阶段：candidates 收进 { name:"batch", source:"user-file", rank:100 }  ← file-source.ts:140-146
   ├─ 同名裁决：winners 里只有这一个 batch ⇒ 未触发 superseded
   └─ 与在席对账：registry.get("batch") 存在且 sourceOf === "ts-builtin"
        ⇒ winners.delete("batch")                                    ← :183-189
        ⇒ skipped.push({ file:".../default/skills/batch/SKILL.md", reason:'protected builtin skill "batch"' })
        ⇒ superseded **为空**（因为内置不在 candidates 里，它没参与同名裁决）
```

**结论**：`superseded` 不能用来判断"内置赢了"——内置保护走的是 `skipped` + `protected builtin skill` 这条**独立分支**。UI 上"我的 Skill 没生效"的提示必须同时读这两个字段，不能只看 `superseded`。

---

## 1. 现状基线（M10 要做的只有"缺"那一栏）

### 1.1 已就绪（M3/M4/M5 交付，M10 一行不重做）

| # | 能力 | 代码证据 | 语义（写清楚，别当黑箱用） |
|---|---|---|---|
| R1 | 用户 Skill 存储位置 | `agent-flow.ts:564` `path.join(dataDir, userId, "skills")` | 与 `config.json`/`map.json` 同级同源；`path.join` 跨平台，无硬编码分隔符 |
| R2 | 三档 rank，**数值小者赢** | `file-source.ts:23-25` | `TS_BUILTIN_RANK=0`、`USER_FILE_RANK=100`、`PROJECT_FILE_RANK=200`；接线处 `agent-flow.ts:577-578` 显式传入。方向是**有意反转**（对标项目赢、我们用户赢），注释已写死防"对标纠正" |
| R3 | `source` 来源标记 | `types.ts:20,27`；`file-source.ts:33` `sourceOf` | `def.source ?? "ts-builtin"`——旧 TS 常量不写回不迁移；`source` **不进** `sameDefinition` 三字段比对（`file-source.ts:388-394`），也**不进** manifest 渲染（`loader.ts:84-86` 只读 name/description） |
| R4 | **内置 Skill 不可被文件覆盖** | `file-source.ts:183-189` | 在席 `sourceOf === "ts-builtin"` ⇒ `winners.delete(name)` + `skipped` + warn `protected builtin skill "<name>"`，**不抛错**。这一条决定了 M10 的 403 语义（§3.2） |
| R5 | 跨用户隔离 | `agent-flow.ts:537` registry per-turn 新建；`file-source.ts:150-153` winners 是函数局部 `Map` | 隔离不是靠权限检查，是靠**实例边界**：A 的 turn 拿不到 B 的 registry 引用。模块级无缓存（`:153` 注释明写"禁模块级缓存"） |
| R6 | 热加载"下一轮生效" | `watcher.ts:78-94` `tryPollSkillWatchers` + `agent-flow.ts:571` 接线 | watcher 只存 `(mtimeMs, size)` 数字快照（`watcher.ts:3-6`），**不读内容、不碰 registry**；生效靠 R2 的每 turn 重读。watcher 挂了只丢"变化日志"，不丢"生效" |
| R7 | 解析与校验内核 | `file-source.ts:260` `parseSkillMarkdown` | 已覆盖：缺 frontmatter / YAML 非法 / 缺 name+description / **name 非 kebab-case** / version 非法 / 正文空。返回判别联合 `{definition} \| {skipped}`（`:56-58`） |
| R8 | kebab-case 正则 | `file-source.ts:18` `KEBAB_CASE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/` | 未导出（`const`，非 `export const`）⇒ **服务层要用同一个规则，必须至少复用同一份判定，不得手抄第二份正则**（§8 T1 处理） |
| R9 | 目录缺席 fail-open | `file-source.ts:304-313` `scanSkillDirectory`（catch → `missing:true`）；`file-source.ts:243-252` `createMissingRootWarnFilter` | 用户根**常态缺席**（用户没建过 `skills/` 就没有），接线处每 turn 重读会刷 warn ⇒ 每进程每根只报首次（`agent-flow.ts:566-568`、`:404` 的 `missingUserSkillRootWarnFilters`） |
| R10 | manifest 定序 | `file-source.ts:195-208` 槽位重放 + `loader.ts:74-90` 按注册序渲染 | 内置三行恒在最前（BATCH→LEARNING→RECAP），项目新名 append，用户新名再 append；同名被覆盖时**原位替换**、行位不动 |
| R11 | 前端不吃 ZIP 的 skill | `share-service.ts:100-160` `packZip` 只 append `manifest.json` + `nodes/**`；`:170-195` `parsePackage` 只认 `manifest.json` 与 `parts[0] === "nodes"` | 导入导出**结构上**不含 `skills/`（§5 的负向断言就钉在这里） |

### 1.2 缺失（= M10 的全部工作）

| # | 缺口 | 后果（用户视角） |
|---|---|---|
| G1 | **没有任何服务层**：`grep -rn "skills-service" packages/` 无命中 | 除手改文件外无法管理 Skill；无校验、无长度上限、无内置保护 |
| G2 | **没有任何路由**：无 `/api/skills/*` 端点（`app.ts:16-35` import 区、`:104-131` 注册区均无） | 前端无从读写；桌面/服务双模式都拿不到 |
| G3 | **没有前端 api 层**：`services/api/index.ts:1-17` 无 `skills.js` 导出 | 无类型化调用入口 |
| G4 | **没有 UI**：`SettingsPanel/` 下只有 `AboutSection.tsx`（`SettingsPanel.tsx:1203` 使用）与 settings 主体；无 `SkillsSection.tsx` | 用户看不见自己有哪些 Skill、不知道被覆盖、不知道"下一轮生效" |
| G5 | **无长度/体积上限** | 用户可写入任意大的 SKILL.md，每 turn 注入 system prompt ⇒ token 爆炸（§3.3） |
| G6 | **无 i18n 词条** | `zh-CN.json:112` 附近有 `settings.about` 等，无 skills 段（§8 T9） |
| G7 | **无"下一轮生效"提示** | M5 的语义（R6）目前只存在于代码注释里，用户看不到 |

---

## 2. 整体设计

### 2.1 服务层 API 契约（`packages/backend/src/services/skills-service.ts`，新建）

构造函数只接 `dataDir`，不接 `req`/`reply`（对齐 `profile-service.ts:23` 的 `new ProfileService(mapService)` / `cache-stats-routes.ts:27` 的 `new ChatService(dataDir)` 范式）：

```ts
import fse from "fs-extra";
import path from "node:path";
import { isValidUserId } from "../agents/path-guard.js";
import { logWarn, logError } from "./logger.js";
import {
  parseSkillMarkdown,
  registerFromDirectories,
  PROJECT_FILE_RANK,
  USER_FILE_RANK,
  sourceOf,
  type SkillRoot,
} from "../agents/skills/file-source.js";
import type { SkillDefinition, SkillSource } from "../agents/skills/types.js";

/** 上限常量（建议值 + 理由见 §3.3）。写入侧硬拒；读取侧只标记。 */
export const SKILL_MD_MAX_BYTES = 64 * 1024;        // 65536
export const SKILL_INSTRUCTIONS_MAX_CHARS = 32_000;
export const SKILL_DESCRIPTION_MAX_CHARS = 2_000;

/** 列表项：一个可管理单元（不一定生效）。 */
export interface SkillListEntry {
  readonly name: string;
  readonly description: string;
  readonly version: number;
  readonly source: SkillSource;
  readonly rank: number;
  /** 是否真的进了本 turn 的 registry（用户 Skill 才可能 false） */
  readonly effective: boolean;
  /** effective=false 的原因；effective=true 时为 null */
  readonly reason: string | null;
  /** 该名字被哪个来源实际占住（诊录用，通常等于生效者 source） */
  readonly effectiveSource: SkillSource | null;
  /** 指令全文长度（字符），UI 用于显示"约 N 字"而不必展开全文 */
  readonly instructionsChars: number;
  /** 用户根里的文件绝对路径；内置/项目级为 null（不给前端暴露项目根绝对路径） */
  readonly filePath: string | null;
  /** 是否超过 §3.3 上限（只读诊断，不阻断列出） */
  readonly oversized: boolean;
}

export interface SkillListResult {
  readonly skills: readonly SkillListEntry[];
  /** 用户根里被 rank / 内置保护压掉的记录（§0.4 的 superseded 语义） */
  readonly superseded: readonly {
    readonly name: string;
    readonly winnerSource: SkillSource;
    readonly loserSource: SkillSource;
  }[];
  /** 用户根缺席（常态；UI 提示"你还没有自己的 Skill"而不是报错） */
  readonly userRootMissing: boolean;
}

export interface SkillDetail extends SkillListEntry {
  /** SKILL.md 全文（含 frontmatter），供 textarea 与"保存前回显确认" */
  readonly raw: string;
  readonly instructions: string;
}

export interface WriteSkillInput {
  readonly name: string;
  /** SKILL.md 全文（含 frontmatter）。服务层做行尾归一 + 校验后落盘 */
  readonly raw: string;
}

export class SkillsService {
  constructor(private readonly dataDir: string) {}

  /** 内置 + 项目级 + 用户级三段的并集；用户根缺席不抛。 */
  async listSkills(userId: string): Promise<SkillListResult>;

  /** 读某个来源的 SKILL.md；不存在 → SkillNotFoundError。 */
  async readSkill(userId: string, name: string, source?: SkillSource): Promise<SkillDetail>;

  /** 新建：目标已存在 → SkillConflictError；内置名 → SkillIsBuiltinError。 */
  async createSkill(userId: string, input: WriteSkillInput): Promise<SkillDetail>;

  /** 覆盖写用户同名 Skill；内置名 → SkillIsBuiltinError；内容非法 → InvalidSkillContentError。 */
  async writeSkill(userId: string, input: WriteSkillInput): Promise<SkillDetail>;

  /** 删用户 Skill；内置名 → SkillIsBuiltinError；本来就没有 → SkillNotFoundError。 */
  async deleteSkill(userId: string, name: string): Promise<{ readonly name: string }>;
}
```

**错误语义（判别式，路由层据此定状态码）**：

```ts
export type SkillsErrorCode =
  | "INVALID_USER_ID"      // → 400
  | "INVALID_SKILL_NAME"   // → 400
  | "INVALID_CONTENT"      // → 400
  | "TOO_LARGE"            // → 400
  | "BUILTIN_PROTECTED"    // → 403
  | "NOT_FOUND"            // → 404
  | "ALREADY_EXISTS";      // → 409

export class SkillsServiceError extends Error {
  constructor(readonly code: SkillsErrorCode, message: string) { super(message); }
}
```

具体例子（一次被拒的保存，服务层的实际路径）：

```
writeSkill("default", { name: "../evil", raw: "---\nname: ../evil\n..." })
  │
  ├─ 1  isValidUserId("default") === true                        ← path-guard.ts:78-80
  ├─ 2  KEBAB_CASE_NAME.test("../evil") === false                ← file-source.ts:18
  │       └─ throw new SkillsServiceError("INVALID_SKILL_NAME",
  │            'invalid skill name "../evil"（只允许 kebab-case：^[a-z0-9]+(?:-[a-z0-9]+)*$）')
  └─ 3  未走到任何 fs 调用 —— 路径根本没被拼出来 ⇒ 不可能发生逃逸
```

**`effective` 的判定口径（这是本节唯一有设计含量的地方）**：不复刻 rank 比较器，而是**调用同一份裁决代码**：

```
statusOf(userId, name):
  ① 扫候选：内置（代码常量）/ 项目根 / 用户根（都调 registerFromDirectories 的扫描语义）
  ② 只在「内置已占该名」时短路 → effective=false, reason='protected builtin skill'
  ③ 否则交回 registerFromDirectories([项目, 用户], { registry: 已注册内置的 registry })，读它返回的
     skipped(含 protected builtin / superseded …) 与 superseded，映射成 effective/reason
  ④ 全程 try 包住 —— 文件↔文件同 rank 异义会抛（file-source.ts:170-172），抛则整体降级为
     "unknown，按未生效显示"（fail-open，绝不因诊断逻辑让列表接口 500）
```

理由：rank 方向是易错共享知识（§0.3），第二份实现必然漂移；复用 `registerFromDirectories` 让"UI 显示的生效状态"与"运行时真正生效的定义"**物理上是同一次裁决**。

### 2.2 HTTP 路由契约（`packages/backend/src/routes/skills-routes.ts`，新建）

**落位范式照抄 `cache-stats-routes.ts`（子插件）+ `batch-query-routes.ts`（`dataDir?` 可注入测试）**：
`FastifyPluginCallback<SkillsRoutesOptions>`、`const dataDir = opts.dataDir ?? config.dataDir`（`batch-query-routes.ts:57-63` 同款）、`app.get<{Params;Body}>` 显式泛型、`done()` 收尾；在 `app.ts:16-35` import 区加一行、`:104-131` 注册区加一行。

| # | 方法 + 路径 | 请求体 | 响应 | 状态码 |
|---|---|---|---|---|
| E1 | `GET /api/skills/:userId` | — | `SkillListResult` | 200 / 400 / 500 |
| E2 | `GET /api/skills/:userId/:name` | — | `SkillDetail` | 200 / 400 / 404 / 500 |
| E3 | `POST /api/skills/:userId` | `{ "name": string, "raw": string }` | `SkillDetail` | 200 / 400 / 403 / 409 / 500 |
| E4 | `PUT /api/skills/:userId/:name` | `{ "raw": string }` | `SkillDetail` | 200 / 400 / 403 / 500 |
| E5 | `DELETE /api/skills/:userId/:name` | — | `{ "name": string }` | 200 / 400 / 403 / 404 / 500 |

**E1 响应示例（真实形状；注意 `effective=false` 的那条）**：

```json
{
  "skills": [
    { "name": "batch", "description": "一次批量生成多个页面（……）。", "version": 1,
      "source": "ts-builtin", "rank": 0, "effective": true, "reason": null,
      "effectiveSource": "ts-builtin", "instructionsChars": 1284,
      "filePath": null, "oversized": false },
    { "name": "recap", "description": "……", "version": 1, "source": "project-file", "rank": 200,
      "effective": true, "reason": null, "effectiveSource": "project-file",
      "instructionsChars": 512, "filePath": null, "oversized": false },
    { "name": "math-drill", "description": "用户要求做口算限时训练时用。", "version": 1,
      "source": "user-file", "rank": 100, "effective": true, "reason": null,
      "effectiveSource": "user-file", "instructionsChars": 96,
      "filePath": "D:\\work_dir\\knowledge_map\\packages\\backend\\data\\default\\skills\\math-drill\\SKILL.md",
      "oversized": false },
    { "name": "batch", "description": "我的批量说明", "version": 1, "source": "user-file", "rank": 100,
      "effective": false, "reason": "protected builtin skill \"batch\"",
      "effectiveSource": "ts-builtin", "instructionsChars": 42,
      "filePath": "D:\\work_dir\\knowledge_map\\packages\\backend\\data\\default\\skills\\batch\\SKILL.md",
      "oversized": false }
  ],
  "superseded": [],
  "userRootMissing": false
}
```

**E3 请求/响应示例（新建成功）**：

```http
POST /api/skills/default
Content-Type: application/json
```
```json
{ "name": "math-drill",
  "raw": "---\nname: math-drill\ndescription: \"用户要求做口算限时训练时用。\"\nversion: 1\n---\n## 口算训练\n先出 10 题，每题限时 15 秒。\n" }
```
```json
{ "name": "math-drill", "description": "用户要求做口算限时训练时用。", "version": 1,
  "source": "user-file", "rank": 100, "effective": true, "reason": null,
  "effectiveSource": "user-file", "instructionsChars": 26,
  "filePath": "…\\data\\default\\skills\\math-drill\\SKILL.md", "oversized": false,
  "raw": "---\nname: math-drill\n…", "instructions": "## 口算训练\n先出 10 题，每题限时 15 秒。" }
```

**E4 的路径名 vs body 名一致性（关键校验）**：URL 里的 `:name` 与 `raw` 里 frontmatter 的 `name` **必须相等**，否则 400：

```json
PUT /api/skills/default/math-drill
{ "raw": "---\nname: math ×2\ndescription: \"x\"\n---\n正文" }
→ 400 { "error": "skill name mismatch: url=\"math-drill\" frontmatter=\"math ×2\"（改名请删除后新建）" }
```

理由：文件路径只由 URL 参数拼（§3.1），若允许两处不一致，"哪份文件被改了"就取决于实现细节。禁改名也让"改名"这个动作退化为删+建，路径安全面收窄成一条。

**状态码表（逐条给触发条件）**：

| 码 | 触发（精确到校验点） | 是否带 `req.log.warn` |
|---|---|---|
| 200 | 写入/读取成功 | — |
| 400 | `isValidUserId` 假；`:name` 非 kebab-case；body 缺 `raw`/`name` 或非 string；`raw` > `SKILL_MD_MAX_BYTES`；`parseSkillMarkdown` 返回 `skipped`；URL 名 ≠ frontmatter 名 | ✅ 必带 |
| 403 | 目标名是内置（`ts-builtin`）的写/删尝试 | ✅ 必带 |
| 404 | `GET`/`DELETE` 目标用户 Skill 不存在（`fse.pathExistsSync` 假） | DELETE 404 带 warn；GET 404 带 warn |
| 409 | `POST` 时用户同名 Skill 已存在；或纯文件↔文件同 rank 异义（`file-source.ts:170-172` 抛出的错误被路由 catch 后判定） | ✅ 必带 |
| 500 | 其余未预期错误（fs 权限、磁盘满） | `req.log.error` |

### 2.3 前端数据流（含 ASCII 图）

```
┌───────────────────────────────────────────────────────────────────────────────────────┐
│ 浏览器 / Electron 渲染进程                                                              │
│                                                                                        │
│  SettingsPanel.tsx（已有，:1203 处 <AboutSection/> 旁挂 <SkillsSection/>）                │
│   │  props: t（i18n）, userId（现有 props 里取）                                          │
│   ▼                                                                                    │
│  components/SettingsPanel/SkillsSection.tsx（新建）                                      │
│   │  · 三段列表：内置(ts-builtin, 只读) / 项目级(project-file, 只读) / 我的(user-file)      │
│   │  · 「我的」项 → 编辑(textarea) / 删除(二次确认) / 新建                                 │
│   │  · 展示 effective=false → 红字 "被 <effectiveSource> 的同名 Skill 覆盖"                │
│   │  · 保存成功后 toast："已保存，下一轮对话生效"（不是"立即生效"，见 R6）                    │
│   ▼  调用（无 fetch 裸调；禁用 require()）                                                 │
│  services/api/skills.ts（新建）                                                           │
│   │  export async function apiListSkills(userId, transport = defaultTransport())          │
│   │  export async function apiReadSkill(userId, name, transport?)                         │
│   │  export async function apiCreateSkill(userId, input, transport?)                       │
│   │  export async function apiWriteSkill(userId, name, raw, transport?)                    │
│   │  export async function apiDeleteSkill(userId, name, transport?)                        │
│   ▼  transport.request("<channel>", { _url, ... })                                        │
│  services/api/transport.ts:24 defaultTransport()                                          │
│   ▼                                                                                       │
│  services/http-transport.ts:216-229 channelToHttpRequest()                                 │
│   │  · url = baseUrl + params._url（baseUrl 空 = 同源相对路径，server 模式）                  │
│   │  · method = params._method ?? "GET"                                                    │
│   │  · body = 去掉 _url/_method/userId 后的 JSON.stringify(rest)（GET 无 body）              │
│   │  · 非 2xx → throw new Error(`Request failed: ${status} ${text}`)（:47-50）              │
└──────────────────────────────────────────┬────────────────────────────────────────────┘
                                           │ HTTP（两种模式同一条路，见 §6.1）
                                           ▼
┌───────────────────────────────────────────────────────────────────────────────────────┐
│ /api/skills/*  →  routes/skills-routes.ts（新建）                                        │
│   · isValidUserId → 400 + req.log.warn（profile.ts:32-35 范式）                          │
│   · 逐条 catch：4xx 前 req.log.warn({userId,name,err}, "skills: …")（红线）                │
│   · 其余 catch：req.log.error({userId,name,err}, "skills: … failed")（红线）              │
└──────────────────────────────────────────┬────────────────────────────────────────────┘
                                           ▼
┌───────────────────────────────────────────────────────────────────────────────────────┐
│ services/skills-service.ts（新建，构造函数只接 dataDir，无 req）                            │
│   · 校验链（§2.4）→ 路径拼装（§3.1）→ fse 读写删                                           │
│   · list 走 registerFromDirectories 复用裁决（§2.1）                                       │
│   · 一律拒绝写内置（§3.2）；超限一律 400（§3.3）                                            │
└──────────────────────────────────────────┬────────────────────────────────────────────┘
                                           ▼
┌───────────────────────────────────────────────────────────────────────────────────────┐
│ 文件系统：data/{userId}/skills/<name>/SKILL.md                                           │
└──────────────────────────────────────────┬────────────────────────────────────────────┘
                                           │  ⚠ 没有通知、没有推送、没有 revision
                                           ▼
┌───────────────────────────────────────────────────────────────────────────────────────┐
│ 用户**下一轮**发消息 → agent-flow.ts:537 新建 registry → :575-587 registerFromDirectories │
│   → :624 systemPrompt += buildManifestSection()  ⇒ "下一轮生效"                           │
└───────────────────────────────────────────────────────────────────────────────────────┘
```

**为什么没有推送**：M5 的 watcher（`watcher.ts:78-94`）只在 turn 起点 `pollOnce`，且它的产物只是 trace 里的一条 `skills-reloaded`（`agent-flow.ts:594-596`）——**没有任何订阅者**。M10 不新增事件总线（对齐 M5 注释"无 revision、无事件总线"）。

### 2.4 保存前校验链（`raw` → 落盘，七道闸，逐道给反例）

`writeSkill` / `createSkill` 共用同一条链；顺序不可换（先便宜后昂贵、先语法后语义）：

```
raw(string)
  │
  ├─ ① 类型与非空：typeof raw === "string" && raw.length > 0
  │     反例：{ } / null / 123            → 400 INVALID_CONTENT "raw must be a non-empty string"
  │
  ├─ ② 体积：Buffer.byteLength(raw, "utf8") <= SKILL_MD_MAX_BYTES(65536)
  │     反例：70KB 文件                    → 400 TOO_LARGE
  │
  ├─ ③ 行尾归一：raw.replace(/\r\n?/g, "\n")   ← 归一是**改写**，故必须在解析前做，落盘也写归一后的字节
  │     反例：CRLF 文件                   → 不拒绝；归一后落盘（理由：SKILL.md 是提示词字节，行尾必须确定）
  │
  ├─ ④ name：KEBAB_CASE_NAME（复用 file-source.ts:18 的同一份判定）
  │     反例："../evil" / "C:\\evil" / "/etc/x" / "Batch" / "batch_skill" / "  batch  " / "" / "批量"
  │                                      → 400 INVALID_SKILL_NAME（**路径根本没拼出来**）
  │
  ├─ ⑤ URL 名 vs frontmatter 名一致（仅 E4）→ 400 INVALID_SKILL_NAME "skill name mismatch: …"
  │
  ├─ ⑥ 解析：parseSkillMarkdown(normalized)  ← file-source.ts:260，唯一权威解析器
  │     "skipped" in parsed 时按 reason 分类拒：
  │       · missing YAML frontmatter        → 400 INVALID_CONTENT（"缺少 --- 头部"）
  │       · invalid YAML frontmatter        → 400 INVALID_CONTENT（含块标量 |/>、flow {}/[]、重复键）
  │       · frontmatter requires name and description → 400（缺 description 或 description 空）
  │       · invalid skill name "<x>"        → 400（与 ④ 同因，双层不打架）
  │       · invalid version "<x>"           → 400（0 / x / 1.5）
  │       · empty instructions              → 400 INVALID_CONTENT（**空正文**）
  │
  └─ ⑦ 上限：description.length <= 2000 && instructions.length <= 32000
        反例：32001 字正文                   → 400 TOO_LARGE
  │
  ▼
  fse.ensureDir(join(dataDir, userId, "skills", name)) + fse.writeFile(join(...,"SKILL.md"), normalized, "utf8")
  │  （覆盖写用 writeFile，不做 tmp→rename —— 理由见 §3.2 末）
  ▼
  回读校验（防"写进去的东西解析不出来"）：readFileSync + parseSkillMarkdown 再跑一次，
  失败则 logError 并抛 500（不静默返回成功）
```

**逐种非法输入的拒法与文案（就是 §5 的 TC-M10-2 表）**：

| 非法输入 | 命中闸 | code | 用户可见文案（中文，服务层生成，路由原样透传） |
|---|---|---|---|
| `raw = "## 没有 frontmatter"` | ⑥ | `INVALID_CONTENT` | `SKILL.md 缺少 YAML frontmatter（首行必须是 ---）` |
| 有 name、无 description | ⑥ | `INVALID_CONTENT` | `SKILL.md 的 frontmatter 必须同时包含 name 和 description` |
| `description: ""` | ⑥ | `INVALID_CONTENT` | 同上 |
| frontmatter 合法、正文全空白 | ⑥ | `INVALID_CONTENT` | `SKILL.md 正文不能为空（正文就是注入模型的指令）` |
| `description: |`（块标量） | ⑥ | `INVALID_CONTENT` | `frontmatter 只支持单行标量，不支持块标量/嵌套结构` |
| `version: 0` / `version: x` | ⑥ | `INVALID_CONTENT` | `version 必须是正整数` |
| URL `math-drill` vs `name: math x` | ⑤ | `INVALID_SKILL_NAME` | `skill name mismatch: url="math-drill" frontmatter="math x"（改名请删除后新建）` |
| `name: Batch` / `name: batch_skill` | ④/⑥ | `INVALID_SKILL_NAME` | `非法 Skill 名 "Batch"：只允许小写 kebab-case（^[a-z0-9]+(?:-[a-z0-9]+)*$）` |
| `name: ../evil` | ④ | `INVALID_SKILL_NAME` | 同上（**不拼路径**） |
| body 70KB | ② | `TOO_LARGE` | `SKILL.md 超过 64KB 上限` |
| 正文 32001 字 | ⑦ | `TOO_LARGE` | `instructions 超过 32000 字上限` |

---

## 3. 安全设计（M10 的命门：**用户 Skill 文本就是提示词，写入即注入**）

> 一句话前提：这个接口写的是**下一轮 system prompt 的一部分**（`agent-flow.ts:624` 把 `buildManifestSection()` 追加进 system；runN 还会追加 `instructions` 全文）。所以 M10 的写入端点等价于"让用户往 system prompt 里贴字"。下面六条逐条给防法。

### 3.1 路径逃逸：`../`、绝对路径、Windows 盘符

**防法（三闸串联，任何一闸单独都不够）**：

```
                     ┌─────────────────────────────────────────────┐
请求 :userId ───────►│ 闸1  isValidUserId(userId)                   │
                     │     path-guard.ts:78-80                     │
                     │     /^[a-zA-Z0-9_-]+$/ && 1..64             │
                     │     拒: ".." "." "a/b" "a\b" "C:" "用户1"     │
                     └──────────────────┬──────────────────────────┘
                                        ▼
请求 :name ─────────►┌─────────────────────────────────────────────┐
                     │ 闸2  KEBAB_CASE_NAME.test(name)              │
                     │     file-source.ts:18                       │
                     │     ^[a-z0-9]+(?:-[a-z0-9]+)*$              │
                     │     拒: ".." "../x" "/etc/x" "C:\x" "a/b"    │
                     │        "a\b" ".hidden" "Batch" "批量" "a..b"  │
                     └──────────────────┬──────────────────────────┘
                                        ▼
                     ┌─────────────────────────────────────────────┐
                     │ 闸3  只用**常量形状**拼路径，不用请求里的任何   │
                     │      其它片段；拼完再断言前缀                  │
                     │      path.join(dataDir, userId, "skills",    │
                     │                name, "SKILL.md")             │
                     └──────────────────┬──────────────────────────┘
                                        ▼
                     ┌─────────────────────────────────────────────┐
                     │ 断言 resolved.startsWith(                    │
                     │        path.join(dataDir, userId, "skills")   │
                     │        + path.sep)                            │
                     │ 失败 → logError + 抛 500（防御性，正常不可达） │
                     └─────────────────────────────────────────────┘
```

具体例子（三个真实形状的恶意输入，全部在闸 2 被拦、**根本没进 fs**）：

| 输入 `:name` | 闸 2 判定 | 若不拦会拼出（Windows） | 若不拦会拼出（Linux） |
|---|---|---|---|
| `..` | ✗（正则要求至少一个 `[a-z0-9]` 段） | `…\default\skills\..\SKILL.md` | `…/default/skills/../SKILL.md` |
| `../../config` | ✗（含 `.` 与 `/`） | `…\default\skills\..\..\config\SKILL.md` | `…/default/skills/../../config/SKILL.md` |
| `C:evil` | ✗（含 `:` 与大写） | `…\default\skills\C:evil\SKILL.md` | 同名目录 |

**为什么不能只靠 kebab-case 校验（本节必须答的问题）**：

1. **kebab 是"名字合法性"，不是"边界归属"**：正则只保证"这个名字像个 slug"，它**不保证拼出来的路径落在用户根内**。一旦将来有人为了"更好用的名字"放宽正则（例如允许 `.` 或允许 `_`），逃逸立刻复现——`a..b` 就含 `..`。边界断言（闸 3）是与名字规则**正交的第二道锁**：即使正则被放宽或写错，`startsWith(skillsRoot + sep)` 仍会拦下。
2. **`isValidUserId` 拦不住 `name`**：`userId` 与 `name` 是两个独立参数（`/api/skills/:userId/:name`），闸 1 只管前者。
3. **`path.join` 不做沙箱**：`path.join("data","default","skills","..")` 会**正常返回** `data/default`——它归一化但不拒绝。所以 `path.join` 是"跨平台正确"的工具（红线：禁止硬编码分隔符），**不是安全机制**。安全机制是闸 2 + 闸 3。
4. **Windows 特例**：`C:evil` 这种"驱动器相对路径"在 Windows 上是有效路径形态，Linux 上只是一个怪目录名 ⇒ 同一份恶意输入在双平台上表现不同。只有**正则白名单**（只允许 `[a-z0-9-]`）能把它一次挡住，因为白名单不依赖平台语义。（`path-guard.ts:118-127` 的 `isValidHtmlFilename` 用 `^[A-Za-z]:` 显式拦盘符，是黑名单思路；Skill 名这里用白名单，更强。）

### 3.2 内置 Skill 不可改不可删

**规则**：`name` 属于内置三 Skill（`BATCH_SKILL` / `LEARNING_SKILL` / `RECAP_SKILL` 的 `manifest.name`，即 `batch` / `learning` / `recap`）时，`writeSkill` 与 `deleteSkill` 直接 403，**不落盘、不产生任何文件**。

具体例子（用户试图改内置 batch）：

```
PUT /api/skills/default/batch  { raw: "---\nname: batch\ndescription: \"我的\"\n---\n…" }
  │
  ├─ 路由：isValidUserId / kebab 通过
  ├─ 服务：registry 侧查——内置集合命中 "batch"
  │     sourceOf(BATCH_SKILL) === "ts-builtin"                     ← file-source.ts:33-35（缺席即内置）
  │     → throw new SkillsServiceError("BUILTIN_PROTECTED", '内置 Skill "batch" 不可修改或删除')
  └─ 路由 catch：
        req.log.warn({ userId: "default", name: "batch", code: "BUILTIN_PROTECTED" },
                     "skills: PUT /api/skills/:userId/:name rejected — builtin protected")
        reply.code(403).send({ error: '内置 Skill "batch" 不可修改或删除' })
```

即便绕过服务层直写文件（例如用户自己在文件系统里建 `data/default/skills/batch/SKILL.md`），**M4 的运行时保护仍然生效**：`file-source.ts:183-189` 会把这份文件丢进 `skipped` + warn `protected builtin skill "batch"`，registry 里 `batch` 依旧是代码常量那一份。服务层的 403 是**同一红线的第二道**（UI 侧友好提示），不是唯一防线。

**为什么用户目录里的同名文件不会污染内置**：见 §0.3 的 rank 表——内置 rank 0 **在数值上就赢**，且代码里对 `sourceOf === "ts-builtin"` 是**硬短路**（`:183`），不参与 rank 比较。

**写入实现的一个取舍**：覆盖写用 `fse.writeFile`（直接截断重写），不用 `services/concurrency/atomic-rename.ts` 的 tmp→rename。
- 理由：用户 Skill 文件**只有本进程这一处在写**（M10 是唯一写入者），不存在 plan §4.1 里"runner 与 resume 抢写"那种并发窗口；且单文件 < 64KB，写失败的最坏后果是"下一轮 manifest 少一行/多一行"，不损坏任何已有数据。
- 代价与兜底：Windows 上 `EPERM`（杀软/索引器短暂占用）会导致 500；路由层把它当 500 记录并**不重试**（重试会让"用户以为没保存"变成"其实保存了两次"，语义更糟）。用户重按保存是幂等覆盖写。

### 3.3 文件大小 / 长度上限（建议值 + 理由）

| 项 | 建议值 | 理由（全部落到"注入物"这一事实） |
|---|---|---|
| `SKILL.md` 全文 | **64 KB**（65536 字节） | 单文件体积闸。当前最大的真实 Skill 文件是 `packages/backend/skills/batch/SKILL.md`，约 3.7 KB（30 行）；64 KB 给出 ~17× 余量，同时把"贴一整个网页进 description"这类误用挡在外面 |
| `instructions` 正文 | **32 000 字** | instructions 在 runN 会**全文**追加进 system（`buildNextRunSystem`，`agent-flow.ts:613`）。32K 字 ≈ 24K~48K token（中英混合），已经是"能吃光上下文的量级"；再大就不是 Skill 而是"塞一份文档进 prompt" |
| `description` | **2 000 字** | description 在 run1 进 manifest，是**每次 run1 都要付的固定成本**，且逐行渲染（`loader.ts:84-86`）。现网最长的内置 description 约 120 字（`skills/batch/SKILL.md:3`），2000 字留足表达空间；超过就该拆 Skill 或把细节写进 instructions |
| 单用户 Skill 目录数 | **不做硬上限**（建议 > 20 个时 UI 提示） | 每个 Skill 只在 manifest 里占一行（几十字节），行数不构成 token 风险；真正的风险是 description 长度，已由上一行覆盖 |
| kebab 名长度 | 由 `KEBAB_CASE_NAME` 天然限（无上限正则） | 实际受文件系统名长限制（Windows 260 路径上限）；§9 待现场确认项列出 |

**上限撞线的处理方向（重要）**：写入侧是**硬拒（400）**，读取侧是**标记不拒**（`oversized: true` + `logWarn`），运行时侧是 **fail-open 跳过**（`scanSkillDirectory` 读失败/解析失败一律 skip，`file-source.ts:128-139`）。

具体例子（用户把 200KB 的 SKILL.md 直接拷进用户根，绕过 UI）：

```
1. 下一轮 turn：scanSkillDirectory 读到 200KB 文件，parseSkillMarkdown 通过（解析器不设上限）
   → 该 Skill 进 registry，manifest 多一行，instructions 全文进 runN system
   → 后果：token 爆炸、回复被截断（对齐 CLAUDE.md「推理模型 maxOutputTokens」那条故障模式）
2. GET /api/skills/:userId 把它标 oversized: true
   → UI 显示红字「超过上限，建议删除或精简」
```

⇒ 所以 §8 的 T 项里含一条**运行时读取侧的上限检查**（在读文件前 `statSync().size` 超限即 skip + warn），把"绕过 UI 的坏文件"的最坏后果从"吃掉上下文"降级为"该 Skill 不生效"。这是 M10 唯一一处**改运行时读路径**的改动，必须按 §6.3 回滚粒度单独成一个 T 项。

### 3.4 覆盖同名关系怎么向用户呈现（用 `superseded` 语义）

三种"我的 Skill 没生效"，**在 UI 上是三种不同的话**（对应三个不同的返回字段）：

| 用户看到的现象 | 数据来源 | UI 文案（建议） | 用户该怎么办 |
|---|---|---|---|
| 我建了 `greet`，项目里也有 `greet`，我的赢了 | `effective: true`、`effectiveSource: "user-file"` | 无提示（正常）；项目段那一行加灰字「被你的同名 Skill 覆盖」 | 无需操作 |
| 我建了 `batch`（内置也有），我的没生效 | `effective: false` + `reason: 'protected builtin skill "batch"'` + `skipped[].reason`（`file-source.ts:185`） | 我的段显示「**内置 Skill 不能被覆盖**；你的这份不会生效，删除它或改名」 | 改名，或删除 |
| 我建了 `x`，同时项目里也有 `x` 且**同 rank**、内容不同 | `registerFromDirectories` **抛错**（`file-source.ts:170-172`）；`listSkills` 的 try 兜住 → 该项 `effective: false`、`reason: "unknown（同名异义，裁决失败）"` | 我的段显示「同名冲突：与项目级 Skill 定义不一致，需改名」 | 改名（同 rank 无法裁决，见 M4 §2.2） |

具体例子（第二种，UI 呈现的关键数据就在这一个响应里）：

```json
{ "name": "batch", "source": "user-file", "rank": 100,
  "effective": false,
  "reason": "protected builtin skill \"batch\"",
  "effectiveSource": "ts-builtin" }
```

**注意"日志与返回值同源"**：`skipped[].reason` 就是 warn 的尾巴（`file-source.ts:44` 注释明写"两者同源"）⇒ UI 显示的 reason 与后端日志里的字符串**逐字相同**，出问题时可以直接拿 UI 文案去 grep 日志。

### 3.5 为什么"不做禁用开关"不会导致无法关闭某个 Skill（决策 D5）

**结论：关闭能力存在，只是它的实现是"删自己的同名 Skill"，而不是"打一个 enabled 标记"。**

具体例子（用户想"这个 Skill 太吵了，关掉"）：

| 想关掉的 Skill | 用户能做什么 | 结果 | 依据 |
|---|---|---|---|
| 自己建的 `math-drill`（`user-file`，rank 100） | `DELETE /api/skills/default/math-drill` | 文件删除；下一轮 turn 重读后 registry 里没有它 ⇒ manifest 少一行、instructions 不再注入 | R2 + R6 |
| 内置 `batch`（`ts-builtin`，rank 0） | ❌ 删不掉（403）；❌ 覆盖不了（protected skip）；**只能不提"批量"这类触发词** | 这是**有意保留的能力不可关闭性** | `file-source.ts:183-189` |
| 项目级 `recap`（`project-file`，rank 200） | 建一个同名用户 Skill（rank 100 赢）用**空指令替换**？→ ❌ 不行：⑥ 闸拒空正文 | 也关不掉 | §2.4 闸 ⑥ |

**为什么这是对的（三条）**：
1. **禁用状态存在哪**是第一个问题。选项有：`SkillDefinition.enabled` 字段（改 `types.ts` + 改 registry 语义 + 改 manifest 渲染）；或 `config.json` 里一个 `disabled_skills: string[]`（改数据 schema ⇒ 触发数据版本升级流程，红线 §9.3）。两者都比"删文件"贵一个量级，且都会让**装配字节**变得依赖于一个运行时开关 ⇒ 金丝雀（plan §3.3）失去"同一输入字节相同"的判据。
2. **"关掉"的真实需求已被覆盖**：用户能关掉**所有自己加的**东西（删文件），关不掉**系统基础能力**（内置三 Skill）——后者恰恰是产品语义（`batch` 关掉会让"建页"能力消失）。
3. **D5 已拍板**（plan §12）：本设计不改决策，只把"关闭路径"写清楚，避免实现者自作主张加 `enabled` 字段。

### 3.6 其余四条（一并列清，逐条有落点）

| 风险 | 防法 | 落点 |
|---|---|---|
| 保存的内容与用户看到的不一致（UI 显示的全文 ≠ 落盘字节） | 保存响应**回传落盘后的解析结果**（`SkillDetail.raw` = 归一后的字节），UI 用响应覆盖 textarea；§2.4 末尾还有"回读再解析一次" | E3/E4 响应体 |
| 前端 XSS（instructions 是任意文本，渲染时若用 `dangerouslySetInnerHTML`） | `SkillsSection` 一律用 React 文本节点渲染（`{skill.instructions}`），**禁 `dangerouslySetInnerHTML`**；`<textarea value=…>` 天然转义 | §8 T8 检查项 |
| 跨用户越权（A 的 token 请求 B 的 userId） | **本切片不新增鉴权机制**：`/api/skills/*` 不在 `app.ts:82-91` 的豁免前缀里 ⇒ 继承全局 cookie guard（`app.ts:76-98`）。cookie 有效即"已登录"，userId 由前端传——与现有全部 `/api/:userId/*` 端点同口径 | 与 `cache-stats-routes.ts:19` 注释"零代码鉴权"同构 |
| 用户 Skill 污染选路基线 / report | `source` 标记已就绪（R3），但 M4 只留标记未做治理；**M10 不改基线脚本**，仅在 §9 列为确认项 | plan §14 第 5 条 |

---

## 4. 数据与文件清单（新增/修改文件表）

| # | 路径 | 新增/修改 | 职责 | 是否新增测试 |
|---|---|---|---|---|
| F1 | `packages/backend/src/services/skills-service.ts` | **新增** | 五方法 CRUD + 校验链 + 上限常量 + `SkillsServiceError` 判别式 | ✅ `skills-service.test.ts`（新建） |
| F2 | `packages/backend/src/routes/skills-routes.ts` | **新增** | 五个端点 + 鉴权/校验/日志适配（`FastifyPluginCallback<SkillsRoutesOptions>`） | ✅ `skills-routes.test.ts`（新建） |
| F3 | `packages/backend/src/app.ts` | 修改 | import 区加 `import { skillsRoutes } from "./routes/skills-routes.js";`；注册区加 `await app.register(skillsRoutes);` | ❌（由 F2 的测试覆盖；`:104-131` 是声明式注册，无逻辑） |
| F4 | `packages/backend/src/agents/skills/file-source.ts` | **可选修改** | 把 `KEBAB_CASE_NAME` 导出（`export const`）供服务层复用同一份判定；**若评审禁止动 M3/M4 文件，则替代方案 = 服务层从 `parseSkillMarkdown` 的 skipped reason 反推**（见 §6.2 回滚粒度） | ❌（`file-source.test.ts` 不改；导出常量不改行为） |
| F5 | `packages/frontend/src/services/api/skills.ts` | **新增** | 五个 `apiXxx` 函数 + 请求/响应类型（对齐 `cache-stats.ts:55-72` 形状：`transport.request(channel, { _url, ... })`，404/失败静默或抛按需） | ✅ `skills.test.ts`（新建，vitest） |
| F6 | `packages/frontend/src/services/api/index.ts` | 修改 | 加一行 `export * from "./skills.js";` | ❌ |
| F7 | `packages/frontend/src/components/SettingsPanel/SkillsSection.tsx` | **新增** | 三段列表 + 编辑 textarea + 新建 + 删除确认 + 覆盖提示 + "下一轮生效" toast | ✅ `SkillsSection.test.tsx`（新建，vitest） |
| F8 | `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx` | 修改 | 在 `:1203` 的 `<AboutSection/>` 附近挂 `<SkillsSection t={t} />`；两套布局（移动/桌面）都要接（见 §6.4） | ✅ 在现有 `SettingsPanel.*.test.tsx` 风格下加一条"渲染出 Skills 段"断言（可放 F7 的测试文件） |
| F9 | `packages/frontend/src/i18n/{zh-CN,zh-TW,en-US}.json` | 修改 | 新增 `settings.skills.*`（标题/三段名/新建/删除/保存/下一轮生效/被覆盖提示） | ❌（i18n 有既有校验测试时随其覆盖） |
| F10 | `packages/backend/src/agents/skills/file-source.ts` 或 `skills-service.ts` | **可选新增** | 运行时读取侧上限（`statSync().size > SKILL_MD_MAX_BYTES` ⇒ skip + warn），把"绕过 UI 的巨型文件"降级为"不生效"（§3.3 末） | ✅ 若做，加一条 `file-source` 用例 |
| F11 | `scripts/smoke.manifest.json` | **可选修改** | 若 F1/F2 用例够快，按字母序注册进 backend 段（`background-batch.test.ts` 现位于 `:29`，`prebuild-followup.test.ts` 在 `:48` —— plan §13.4） | ❌ |

**不改的文件（金丝雀结构证明）**：`agents/agent-flow.ts`（接线零改动）、`agents/skills/loader.ts`、`agents/skills/types.ts`、`agents/skills/watcher.ts`、`skills/{batch,learning,recap}/definition.ts`、`services/share-service.ts`、`services/share-migrators.ts`、`packages/shared/**`（⇒ `CURRENT_DATA_VERSION` / `CURRENT_FORMAT_VERSION` 都不动）。

---

## 5. 测试用例

### 5.1 服务层（`packages/backend/src/services/skills-service.test.ts`，`node:test`）

| TC | 场景 | 期望 | 层级 |
|---|---|---|---|
| TC-M10-1 | **CRUD 正常路径**：`createSkill("u1",{name:"greet",raw:<合法全文>})` → `readSkill` → `writeSkill`（改 description）→ `listSkills` → `deleteSkill` | create 返回 `source:"user-file"`、`rank:100`、`effective:true`；磁盘上真的存在 `join(DATA_DIR,"u1","skills","greet","SKILL.md")`；read 的 `instructions` 逐字节等于正文；write 后 description 变、`instructionsChars` 变；list 含该条；delete 后 `pathExistsSync` 假 | 服务 |
| TC-M10-2 | **非法内容逐种被拒**（§2.4 表的 11 行逐行一条断言） | 每条都抛 `SkillsServiceError`（`code`/message 与表一致），且**磁盘无新文件**（`pathExistsSync` 全假）；非法名情形额外断言 `fs` 从未被调用（可用临时目录内文件数不变间接断言） | 服务 |
| TC-M10-3 | **路径逃逸四连**：`name` = `..` / `../../config` / `/etc/passwd` / `C:\\evil`；`userId` = `..` / `a/b` / `用户1` | 全部 `INVALID_SKILL_NAME` / `INVALID_USER_ID`；`DATA_DIR` 之外**无任何文件被创建或读取**（断言：先记 `DATA_DIR` 父目录快照，跑完 deepEqual） | 服务 |
| TC-M10-4 | **内置保护**：`writeSkill("u1",{name:"batch",raw:合法})`、`deleteSkill("u1","batch")` | 都抛 `BUILTIN_PROTECTED`；`data/u1/skills/batch/SKILL.md` 不存在；`DATA_DIR` 未新增任何文件 | 服务 |
| TC-M10-5 | **跨用户隔离**：A 建 `evil-from-a` → 用 B 的 userId 调 `listSkills` | B 的列表**不含** `evil-from-a`；B 的 `readSkill("evil-from-a")` 抛 `NOT_FOUND`；A 的文件仍在（隔离不是"删除"） | 服务 |
| TC-M10-6 | **effective 三种态**：用户建 `greet`（项目也有，用户赢）/ 用户建 `batch`（内置保护）/ 用户建与项目同名同 rank 异义（构造同 rank 场景） | 三种分别得到 `effective:true/effectiveSource:"user-file"`、`effective:false+reason:'protected builtin skill "batch"'`、`effective:false+reason` 含"同名冲突"；**且 listSkills 不抛错**（fail-open） | 服务 |
| TC-M10-7 | **上限**：`raw` 70KB；`instructions` 32001 字；`description` 2001 字 | 三个都抛 `TOO_LARGE`，磁盘无文件 | 服务 |
| TC-M10-8 | **行尾归一**：传入 CRLF 全文 | 落盘字节里**无 `\r`**（`readFileSync(...,"utf8").includes("\r") === false`），且 `parseSkillMarkdown` 能解析 | 服务 |
| TC-M10-9 | **空目录 / 目录缺席不炸**：`data/u1/` 下无 `skills/`；`skills/` 存在但为空；`skills/x/` 存在但无 `SKILL.md`；`skills/y/SKILL.md` 坏文件 | 四种都 `listSkills` 成功返回（`userRootMissing` 分别为 true/false/false/false）；坏文件使 `skills` 少一条但不抛；delete 不存在 → `NOT_FOUND` | 服务 |
| TC-M10-10 | **deleteSkill 后下一轮 manifest 少一行**（**端到端口径**，跨服务层 + file-source） | 建 2 个用户 Skill → 用 `registerFromDirectories` 走一次完整装配，数出 manifest 行数 N；删 1 个 → 再装配一次，行数 `N-1`，且被删名字不在 `buildManifestSection()` 里 | 服务 + 管道 |

### 5.2 路由层（`packages/backend/src/routes/skills-routes.test.ts`，`node:test` + `app.inject`）

harness 照 `batch-query-routes.test.ts:24-28`（`Fastify()` + `register(routes, { dataDir: DATA_DIR })`）+ `cache-stats-routes.test.ts:56-60`（要测鉴权时挂 `cors`/`cookie`/guard）。

| TC | 场景 | 期望 | 层级 |
|---|---|---|---|
| TC-M10-11 | **鉴权继承**：auth 已配置、不带 `session_token` cookie → `GET /api/skills/u1` | 401 `{error:"Authentication required"}`（由 `app.ts:94-97` 的全局 hook 产生，路由自身零代码） | 路由 |
| TC-M10-12 | 各端点 200 正常路径（E1–E5 各一次） | 状态码 + 响应体形状（含 `skills[]` / `raw` / `{name}`） | 路由 |
| TC-M10-13 | 400 家族：非法 userId（`..`、`a b`）；保留名（`con`/`nul`/`aux` 若 §9 确认要拦）；body 非对象 / 缺 `raw`；`raw` 非法内容 | 400 + `error` 文案；**服务端日志有 `req.log.warn`**（harness 用 `logger: { level: "warn" }` + 捕获流断言） | 路由 |
| TC-M10-14 | 403：`PUT /api/skills/u1/batch`、`DELETE /api/skills/u1/batch` | 403 + `error` 含"内置"；磁盘无变化；`req.log.warn` 命中（**红线：403 前必 warn**） | 路由 |
| TC-M10-15 | 404：`GET`/`DELETE` 不存在的用户 Skill | 404；`req.log.warn` 命中 | 路由 |
| TC-M10-16 | 409：`POST` 已存在的用户同名 Skill | 409 | 路由 |
| TC-M10-17 | **导入/导出负向断言（D6）**：① `exportFullMap` 产出的 ZIP entry 名列表**无一**以 `skills/` 开头、无任何 `SKILL.md`；② 造一个含 `skills/evil/SKILL.md` 的 ZIP，`parsePackage` 后 `data/u1/skills/` **不存在** | ① `zip.getEntries().map(e=>e.entryName)` 全在 `{manifest.json} ∪ {nodes/**}`；② `pathExistsSync(join(DATA_DIR,"u1","skills","evil","SKILL.md")) === false`（依据：`share-service.ts:170-195` 只认 `manifest.json` 与 `parts[0]==="nodes"`） | 路由（复用 share harness） |
| TC-M10-18 | 500：把 `dataDir` 指向一个**只读**目录（或用一个同名文件占位使 `ensureDir` 失败） | 500 + `req.log.error` 命中（**红线：每个 catch 必 error 日志**） | 路由 |

### 5.3 前端（`packages/frontend/src/components/SettingsPanel/SkillsSection.test.tsx` + `services/api/skills.test.ts`，vitest）

| TC | 场景 | 期望 | 层级 |
|---|---|---|---|
| TC-M10-19 | mock transport 返回 E1 响应 → 渲染 `SkillsSection` | 三段标题都在；内置项**无**编辑/删除按钮；「我的」项有；`effective:false` 的行显示覆盖提示文案 | 前端组件 |
| TC-M10-20 | 点保存 | `transport.request` 收到的 channel/`_url`/`_method`/body 正确（`PUT` + `/api/skills/u1/greet` + `{raw}`），并显示"下一轮对话生效" | 前端组件 |
| TC-M10-21 | `userRootMissing: true` | 显示"你还没有自己的 Skill"空态，不报错、不显示红字 | 前端组件 |
| TC-M10-22 | `apiListSkills` 的 `_url` 约定 | `_url === "/api/skills/" + encodeURIComponent(userId)`；失败时按设计抛出/静默（对齐 `cache-stats.ts:60-71` 的取舍） | 前端 api |

### 5.4 命令（三种粒度，plan §13.3 固化）

```bash
# 服务层单文件（最常用）
cd packages/backend && node --import tsx --test src/services/skills-service.test.ts

# 路由单文件
cd packages/backend && node --import tsx --test src/routes/skills-routes.test.ts

# 前端单文件
cd packages/frontend && npx vitest run SkillsSection

# 全量门（提交前）
node scripts/test.mjs smoke         # 快圈（~160s）
node scripts/test.mjs pre-commit    # 全量 mock = smoke ∪ smoke-slow
```

Node 必须 **v20.19.1**（`node --version` 先验；不一致则 `nvm use 20.19.1 && npm install`）。

---

## 6. 兼容与回滚

### 6.1 双模式不可互伤（含"为什么新路由天然双模式可用"的依据）

**结论：新增 HTTP 路由天然双模式可用，因为 desktop 与 server 现在跑的就是同一条 HTTP 通路。**

依据链（三条，逐条可核对）：

```
1. 前端两种模式都装 HttpTransport
   packages/frontend/src/index.tsx:26-33
     // "Both desktop and server modes now use HttpTransport."
     mode === "desktop" → new HttpTransport({ baseUrl: "http://localhost:3001" })   ← :30
     else               → new HttpTransport()                                       ← :32
2. 桌面端的后端是 fork 出来的 Fastify（同一份 app.ts，同一份路由注册表）
   packages/electron/src/... backend-process.ts fork → packages/backend/src/server-main.ts
   ⇒ app.ts:104-131 注册了什么，桌面端就有什么
3. IPC 只剩桌面专属操作（不开窗口、不读进程信息这类的），与 Skill 无关
   packages/electron/src/desktop-ipc.ts:4-9（plan §9.2 第 4 条引用）
```

因此 M10 **一行 IPC 代码都不加**：桌面端走 `http://localhost:3001/api/skills/*`，服务端走同源 `/api/skills/*`（baseUrl 为空，`http-transport.ts:221`）。**风险点不是传输层，而是 `dataDir` 的取值**：桌面端后端的 cwd 决定了 `config.dataDir`（本机 `packages/backend/data`），而 `agent-flow` 读的是同一个 `dataDir` ⇒ 写进 `data/{userId}/skills/` 的文件正是下一轮 turn 会读的那份。这一条必须实测（§9 确认项 5）。

### 6.2 回滚（< 15 分钟，逐文件）

| 回滚动作 | 命令 | 影响面 |
|---|---|---|
| 删服务层 + 路由 + 路由测试 | `rm packages/backend/src/services/skills-service.ts packages/backend/src/routes/skills-routes.ts packages/backend/src/routes/skills-routes.test.ts packages/backend/src/services/skills-service.test.ts` | 后端回到 M5 状态 |
| revert `app.ts` 两行 | 删 import 行 + `await app.register(skillsRoutes);` | 端点消失 |
| 前端：删 `SkillsSection.tsx` + `api/skills.ts` + 测试；revert `api/index.ts` 一行与 `SettingsPanel.tsx` 一处挂载 | 同上 | UI 回到无 Skill 管理 |
| i18n：revert 三个 json 的 `settings.skills` 段 | `git checkout -- packages/frontend/src/i18n/*.json` | 无残留键（不影响其它页） |
| **若做了 F4（导出 `KEBAB_CASE_NAME`）** | revert 一个 `export` 关键字 | 行为零变化（纯可见性） |
| **若做了 F10（运行时读取侧上限）** | revert `scanSkillDirectory` 里那个 `statSync().size` 判断 | 巨型文件重新能被读入（回到 M5 行为） |

**用户数据不留残渣、也无迁移**：回滚后 `data/{userId}/skills/` 里的文件仍在磁盘上，只是**没人读写**（agent-flow 仍然每 turn 读它们——注意：这一点必须明确，见下方）。

> ⚠ **回滚的一个真实边界**：回滚的是"管理界面"，**不是"文件源生效"**。M4 的接线（`agent-flow.ts:562-597`）在回滚后依然每 turn 读取 `data/{userId}/skills/`。所以已写入的用户 Skill **会继续生效**。要彻底回到"无用户 Skill"状态，需额外删除用户根或 revert M4 接线。这条必须写进回滚说明，否则会被误解成"回滚 = 恢复原样"。

### 6.3 不需要迁移的东西（逐项声明）

- `CURRENT_DATA_VERSION` **不动**：M10 不新增/不修改任何 schema 字段（用户 Skill 是旁路文件，不进 `map.json`/`config.json`/`node.json`）。
- `CURRENT_FORMAT_VERSION` **不动**：ZIP 格式一字不改（D6 ⇒ 结构上就不含 skills）。
- **重录影响：零**。用户 Skill 是运行时数据，不进任何 `test-cases` fixture、不进基线；§5 的测试全部用 `data-test-*` 临时目录。
- `assembly-hash` **不受影响**：内置三 Skill 的装配字节不变（新增的是"用户目录里有/没有文件"这一运行时变量，不在任何 mock 基线的输入里）。金丝雀按 M10 的性质是"**在无用户 Skill 的环境下三元组逐字节相同**"。

### 6.4 移动端 / 桌面端两套布局

红线段：前端有两套布局（`DeviceContext` / `useIsMobile()`，见 `Layout.tsx` 的 `if (!isMobile)` 与 `// MOBILE LAYOUT` 两支）。`SettingsPanel` 是**两端共用**组件，但：
- 桌面端从 `LeftSidebar` 的"设置"进入；
- 移动端从 `MobileBottomNav` → `MoreActionSheet` → 设置进入。

⇒ 只在桌面端路径可见的挂载点会造成移动端用户永远看不到 Skill 管理。M10 的验收必须**两端各点一次**（§10 出口标准 E4）。

---

## 7. 风险与红线

### 7.1 风险

| # | 风险 | 缓解 |
|---|---|---|
| K1 | 用户 Skill 文本 = 任意提示词注入（可让模型改行为/越权表达） | §2.4 七道闸 + §3.3 上限 + 保存前 `raw` 回显确认；**不做禁用开关**是已知代价（D5，§3.5） |
| K2 | 巨型 SKILL.md 吃光上下文 ⇒ 回复截断（对齐 CLAUDE.md 推理模型故障模式） | §3.3 上限 + F10 运行时读取侧上限（把"吃掉上下文"降级为"不生效"） |
| K3 | `effective` 判定漂移（UI 说生效、运行时没生效） | §2.1 复用 `registerFromDirectories` 的**同一次裁决**，不写第二份 rank 比较器 |
| K4 | 用户 Skill 与项目 Skill 同 rank 异义 ⇒ `registerFromDirectories` 抛错 | 接线处已有 try 兜底（`agent-flow.ts:588-593`，降级 builtin-only）；`listSkills` 侧 try 兜住并标 `reason`（§3.4 第三行） |
| K5 | Windows 下写文件 `EPERM`（杀软/索引器占用） | 500 + `req.log.error` + 不重试（§3.2 取舍）；用户在 UI 上重按保存是幂等覆盖写 |
| K6 | 换机/导入导出丢用户 Skill（D6 已知代价） | UI 明示"导出不包含我的 Skill"（沿用 plan §10 第 7 条的处置） |
| K7 | 前端把 instructions 当 HTML 渲染 ⇒ XSS | §3.6 第二条：一律 React 文本节点，禁 `dangerouslySetInnerHTML` |
| K8 | 回滚被误解为"用户 Skill 不再生效" | §6.2 末尾的显式边界声明 |

### 7.2 红线（写进文档 = 实施时不可违反）

1. **禁用 `any`**；`unknown` 最小化；全 ESM（禁 `require()`；前端 `require()` 在生产构建必炸）。
2. **服务层不得依赖 `req`/`reply`**：`SkillsService` 构造函数只接 `dataDir`；路由层做全部 HTTP 适配。
3. **路由层日志**：每个 `catch` 必 `req.log.error({ ctx }, msg)`；每个 `reply.code(4xx)` 前必 `req.log.warn`；**禁止空 catch**。
4. **服务层日志**：`logWarn`（预期错误：不存在、首次初始化）/ `logError`（不预期）；禁止 `console.*` 出现在路由代码里。
5. **路径统一 `path.join()`**，禁止硬编码 `/` 或 `\`；禁 `localeCompare` 排序（跨平台恒定用 ASCII 序）。
6. **不动提示词一字**（BASE / Skill instructions / 工具 description / 子代理 prompt）。
7. **不增删 run1/runN 工具集与顺序**（`tool-order-snapshot.test.ts` 是现状锁，改 M10 不许它变红）。
8. **不动 `CURRENT_DATA_VERSION` / `CURRENT_FORMAT_VERSION`**。
9. **不改传输层**（`transport.ts` / `http-transport.ts` 一行不动）。
10. **不动 turn 外调用**（标题/引导词/guard/quiz 判分）。
11. **移动端/桌面端两端都要能用**（§6.4）。
12. **D5 / D6 不得擅改**：不加 `disabled` 列表、不加 `enabled` 字段、registry 恒全量注册；用户 Skill 不进 ZIP（导出不写、导入不读）。

---

## 8. TODO 实施清单（按依赖排序，每项：改哪 + 加什么测试 + 验证命令）

> 顺序原则：先建"能测的地基"（T1），再服务层（T2-T4），再路由（T5-T6），再前端（T7-T9），最后收尾（T10-T12）。T4 依赖 T2/T3，T6 依赖 T5，T8 依赖 T7。

| T | 依赖 | 改哪个文件 | 加什么测试 | 验证命令 |
|---|---|---|---|---|
| **T1** | — | `packages/backend/src/services/skills-service.ts`（先只放类型 + 常量 + 错误类 + `statusOf` 骨架）；可选 `file-source.ts` 导出 `KEBAB_CASE_NAME` | 无（纯类型地基） | `cd packages/backend && npx tsc --noEmit` |
| **T2** | T1 | 同 F1：实现 `listSkills` / `readSkill` | TC-M10-6、TC-M10-9 | `cd packages/backend && node --import tsx --test src/services/skills-service.test.ts` |
| **T3** | T2 | 同 F1：实现 `writeSkill` / `createSkill`（§2.4 七道闸 + 回读校验） | TC-M10-1、TC-M10-2、TC-M10-7、TC-M10-8 | 同上（先红后绿：TC-M10-2 的 11 行逐行先失败） |
| **T4** | T3 | 同 F1：实现 `deleteSkill` + 内置保护 | TC-M10-4、TC-M10-3、TC-M10-5、TC-M10-10 | 同上 |
| **T5** | T4 | `packages/backend/src/routes/skills-routes.ts`（新建，E1–E5；照 `cache-stats-routes.ts` / `batch-query-routes.ts` 形状） | TC-M10-12、TC-M10-13、TC-M10-14、TC-M10-15、TC-M10-16、TC-M10-18 | `cd packages/backend && node --import tsx --test src/routes/skills-routes.test.ts` |
| **T6** | T5 | `packages/backend/src/app.ts`（import + register 各一行） | TC-M10-11（鉴权继承，可放 T5 的测试文件里，用 cookie guard harness） | `cd packages/backend && node --import tsx --test src/routes/skills-routes.test.ts` + `node scripts/test.mjs smoke` |
| **T7** | T6 | `packages/frontend/src/services/api/skills.ts`（新建）+ `api/index.ts` 一行导出 | TC-M10-22 | `cd packages/frontend && npx vitest run src/services/api/skills.test.ts` |
| **T8** | T7 | `packages/frontend/src/components/SettingsPanel/SkillsSection.tsx`（新建） | TC-M10-19、TC-M10-20、TC-M10-21 | `cd packages/frontend && npx vitest run SkillsSection` |
| **T9** | T8 | `SettingsPanel.tsx` 挂载一处 + `i18n/{zh-CN,zh-TW,en-US}.json` 加 `settings.skills.*` | 现有 `SettingsPanel.*.test.tsx` 之外补"渲染出 Skills 段"一条 | `cd packages/frontend && npx vitest run SettingsPanel` + 手动两端各点一次 |
| **T10** | T6 | `packages/backend/src/services/share-service.test.ts`（加断言，不改 `share-service.ts`） | TC-M10-17（导出无 `skills/`、导入不写 `skills/`） | `cd packages/backend && node --import tsx --test src/services/share-service.test.ts` |
| **T11** | T4 | （可选）`file-source.ts` `scanSkillDirectory` 加 `statSync().size` 上限 | 新增一条：70KB 的 `SKILL.md` 被 skip 且 reason 可断言 | `cd packages/backend && node --import tsx --test src/agents/skills/file-source.test.ts` |
| **T12** | T1–T11 | `scripts/smoke.manifest.json`（可选注册新用例） | — | `node scripts/test.mjs smoke` → `node scripts/test.mjs pre-commit` |

**开工前自检（plan §13.1 同款）**：

```bash
node --version                 # 必须 v20.19.1
git log --oneline -3           # 确认起点（M0–M7 已完成）
node scripts/test.mjs smoke    # 期望 PASS（2026-09-17 实测 160.5s）
```

**金丝雀（本切片的证明义务）**：
1. **结构**：`git diff --stat` 只涉及 §4 表里的文件；`grep -n "registerFromDirectories\|tryPollSkillWatchers" packages/backend/src/agents/agent-flow.ts` 的结果与改动前**逐字相同**（M10 不碰接线）。
2. **字节**：`tool-order-snapshot.test.ts` 与 `assembly-hash` 相关测试**不改一行仍全绿**。
3. **零重录**：`data-test-*` 临时目录用完即删（对齐 `_test-utils.js` 的 `removeDirWithRetry`），不产生任何 `recorded-responses.json` 变更。

---

## 9. 需现场确认清单（执行时当场核对，不得臆测）

| # | 待确认 | 怎么查 | 影响 |
|---|---|---|---|
| 1 | `KEBAB_CASE_NAME` 是否允许 `export`（F4） | 读 `file-source.ts:18` 现状 + 评审 M3/M4 的"不重做"边界（M4 已经允许 `copyDef` 加一行，说明小改可接受） | 决定服务层是"复用同一份正则"还是"从 `parseSkillMarkdown` 的 skipped reason 反推"；前者更稳 |
| 2 | `data/{userId}/skills/` 是否需要自动创建 | 读 `file-source.ts:304-313`（缺席 → `missing:true`）+ `agent-flow.ts:566-568`（用户根常态缺席是设计语义） | 决定 `createSkill` 直接 `writeFile` 还是先 `ensureDir`（建议 `ensureDir`，且只在写入路径调用） |
| 3 | 用户 Skill 是否污染选路基线 / `cache-hit-report.mjs` | 读 `types.ts:20`（`SkillSource`）+ `file-source.ts:33`（`sourceOf`）+ `scripts/cache-hit-report.mjs` 的分组维度 | 决定 report/基线是否要按 `source` 过滤（M4 只留标记未治理，plan §14 第 5 条） |
| 4 | 保留设备名（`con`/`nul`/`aux`/`prn`/`com1`）在 Windows 上会怎样 | 建 `data/{u}/skills/con/SKILL.md` 实测（Windows 保留名会让 `mkdir` 失败或产生怪路径） | 决定是否在闸 ④ 之后加一条保留名黑名单（当前设计**未含**，是已知盲点）。`KEBAB_CASE_NAME` 不拦 `con`（它是合法 kebab 形态） |
| 5 | 桌面端 `dataDir` 与前端 userId 的实际取值 | `curl "http://localhost:3001/api/debug/process?token=test123"` 看 `cwd/dataDir`；`curl "http://localhost:3001/api/skills/default"` 实跑 | 决定"保存后下一轮真的生效"能否成立（§6.1 的核心假设） |
| 6 | 2000/32000/65536 三个阈值是否有既有常量可复用 | `grep -rn "MAX_.*CHARS\|MAX_BYTES\|bodyLimit" packages/backend/src` | 避免新增一套与既有风格不一致的常量（`app.ts:53` 是全局 `bodyLimit: 50 * 1024 * 1024`，粒度太粗） |
| 7 | `i18n` 三语词条的既有键命名风格（`settings.about` vs `legal.privacyPolicy`） | 读 `zh-CN.json:108-127` | 决定 `settings.skills.*` 的键名落点 |
| 8 | 路由 harness 里"捕获 `req.log.warn` 断言"的既有写法 | `grep -rn "logger:" packages/backend/src/routes/*.test.ts` | TC-M10-13/14/18 的日志断言能否落地（否则降级为"只断言状态码 + 实现里的人肉核对"） |

---

## 10. 出口标准（对齐 plan §8 的 MS8）

| # | 出口条件 | 判据（可机械核对） |
|---|---|---|
| E1 | **设置页能看见/新建/编辑/删除用户 Skill** | TC-M10-19/20/12 全绿；手动：桌面端与移动端各完成一次"新建 → 看到 → 改 → 删" |
| E2 | **改完下一轮生效** | TC-M10-10（装配层面 manifest 行数变化）+ 手动：改 description → 下一轮对话的 run1 manifest 出现新文案（可看 trace 的 `skills-reloaded`，`agent-flow.ts:594-596`） |
| E3 | **内置不可改** | TC-M10-4（服务层）+ TC-M10-14（路由 403 + warn）+ 磁盘无变化 |
| E4 | **非法内容被拒** | TC-M10-2 的 11 行逐行绿 + TC-M10-13 |
| E5 | **路径逃逸被拒** | TC-M10-3（`DATA_DIR` 之外零副作用 deepEqual） |
| E6 | **跨用户隔离** | TC-M10-5 |
| E7 | **D5/D6 落地** | 代码里 `grep -rn "disabled\|enabled" packages/backend/src/services/skills-service.ts packages/backend/src/routes/skills-routes.ts` 为空；TC-M10-17 绿 |
| E8 | **金丝雀不破** | `tool-order-snapshot.test.ts` 不改一行全绿；`git diff --stat` 只含 §4 表内文件 |
| E9 | **全量门** | `node scripts/test.mjs smoke` 全绿；随后 `node scripts/test.mjs pre-commit` 全绿 |
| E10 | **零重录** | `git status` 无 `recorded-responses.json` 变更 |

**出口后的残留（有意保留，写清楚以免被当缺陷）**：`K6`（换机丢 Skill）、`K4`（同名同 rank 异义需改名）、§9 第 4 条（Windows 保留设备名未拦）。

---

## 附：关键文件锚点速查

**本切片新增/改动（§4 表的落点）**

- 服务层：`packages/backend/src/services/skills-service.ts`（新建）
- 路由：`packages/backend/src/routes/skills-routes.ts`（新建）
- 注册：`packages/backend/src/app.ts:16-35`（import 区）、`:104-131`（注册区）
- 前端 api：`packages/frontend/src/services/api/skills.ts`（新建）、`services/api/index.ts:1-17`（加一行导出）
- 前端 UI：`packages/frontend/src/components/SettingsPanel/SkillsSection.tsx`（新建）、`SettingsPanel.tsx:1203`（挂载点，`<AboutSection/>` 旁）
- i18n：`packages/frontend/src/i18n/zh-CN.json:108-127`（`settings` 段）

**复用的既有能力（M3/M4/M5，只读不改）**

- rank 常量（**小者赢**）：`packages/backend/src/agents/skills/file-source.ts:23-25`
- kebab 正则：`file-source.ts:18`（`^[a-z0-9]+(?:-[a-z0-9]+)*$`，未导出）
- 来源标记：`file-source.ts:33` `sourceOf`；`agents/skills/types.ts:20,27`
- 多根裁决（含 `superseded`）：`file-source.ts:108-223`（`skipped` 推入点 `:185`、`:219`）
- 内置保护：`file-source.ts:183-189`
- 解析器：`file-source.ts:260-289`（reason 常量 `:27-30`）
- 目录扫描 / 缺席 fail-open：`file-source.ts:304-329`（`missing:true` 在 `:312`）
- 用户根缺席降噪：`file-source.ts:243-252` `createMissingRootWarnFilter`
- registry 接口：`agents/skills/loader.ts:12-20`（`register/get/list/buildManifestSection`）；manifest 渲染 `:74-90`
- 热加载观测：`agents/skills/watcher.ts:78-94` `tryPollSkillWatchers`
- 接线（M10 不动）：`agents/agent-flow.ts:537`（registry 新建）、`:546-556`（内置注册）、`:562-597`（多根注入 + watcher poll）、`:620-625`（manifest 进 system）
- 项目根解析：`agent-flow.ts:393-397` `resolveProjectSkillsDir`；用户根 `:564` `path.join(dataDir, userId, "skills")`

**范式（照抄对象）**

- 路由落位 + `dataDir?` 注入：`routes/batch-query-routes.ts:57-63`；子插件 + `done()`：`routes/cache-stats-routes.ts:23-52`
- 鉴权/校验/日志：`routes/profile.ts:28-51`（400 + `req.log.warn`）、`:69-75`（Zod → 400、其余 500 + `req.log.error`）
- 全局 cookie guard（继承来源，`/api/skills/*` 不在豁免表内）：`app.ts:76-98`
- `isValidUserId`：`agents/path-guard.ts:78-80`（正则 `:5`）；路径边界写法参考 `:65-72`
- 服务层形状（只接 `dataDir`）：`services/profile-service.ts:23`（`new ProfileService(mapService)`）、`routes/cache-stats-routes.ts:27`（`new ChatService(dataDir)`）
- 日志：`services/logger.ts:54-60`（`logWarn`/`logError`）
- 前端 api 形状：`services/api/cache-stats.ts:55-72`；`_url` 约定 `services/http-transport.ts:216-229`；transport 取值 `services/api/transport.ts:24-29`
- 双模式依据：`packages/frontend/src/index.tsx:26-33`
- 测试 harness：`routes/batch-query-routes.test.ts:24-28`（`Fastify()` + `register`）、`routes/cache-stats-routes.test.ts:56-60`（guard 复刻）、`agents/test-context.ts:18-36`（`TestContext.initUser`）、`agents/skills/file-source-multiroot.test.ts:32-46`（`put`/`skill`/`manifestLines` 小工具）

**SKILL.md 真实形态样例**

- `packages/backend/skills/batch/SKILL.md:1-30`（frontmatter 三字段 + 正文 30 行、最长 description 在 `:3`）
- 生成规则（导出脚本、禁止手抄）：`docs/全面skill化/4. 基础设施详细设计/M3-文件源loader详细设计.md §3.2`

**ZIP 负向断言的依据（D6）**

- 导出只写 `manifest.json` + `nodes/**`：`services/share-service.ts:100-160`（`:111`、`:119`、`:138`、`:145`）
- 导入只认 `manifest.json` 与 `parts[0]==="nodes"`：`services/share-service.ts:170-195`（`:175`、`:181`）
