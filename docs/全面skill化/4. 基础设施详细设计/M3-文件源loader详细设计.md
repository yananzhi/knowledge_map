# M3 详细设计：Skill 文件源 loader（3 天，只动 `agents/skills/`，不接线）

> **实现状态（2026-09-19 核对，以代码为准）：✅ 已实现（commit `7cc9b80`）。** `skills/file-source.ts`、`registerFromDirectory`、三 Skill fixture SKILL.md、等价单测全在。
> 与代码不一致：reason 新增 `oversized`；`loader.ts` 已非"零改动"（M2/M4/M11 追加）；`registerFromDirectory` 落在 `file-source.ts` 且退为多根薄包装。

> 状态：详细设计（只做研究，未写任何文件）。"已验证"指实际核对源码；"需现场确认"执行时当场核对。
> 约束：纯 ESM；不改提示词一字；不增删工具；`tools/index.ts` 一字不动；只读项目目录（用户目录是 M4 的事）；优先零依赖。

---

## 0. 输入与基线

- plan §0 金丝雀 + §5 M3 原文四件套：新增 `skills/file-source.ts`；`loader` 加 `registerFromDirectory`（复用异义拒绝语义）；只读项目目录；三 Skill 导出 fixture 做等价单测。
- M1 职责分离：loader 是地基层，保持零依赖。M2 digest 语义：同实例同内容。
- 行号基线（已验证）：`loader.ts` 全 71 行（校验只有非空名/去空白/非空描述/重复抛错，**无 kebab-case 校验**）；
  `ensureRegisteredSkill` 在 `tools/index.ts:94-107`（M3 不动此文件）；三 Skill 定义 batch 51 行 / learning 64 行 / recap 35 行；
  对标 `parseSkillFile`（缺 matter/缺字段/非法名一律 warn 忽略）、`discoverRoot`（目录→`SKILL.md`、缺席返回 `[]`）、kebab 正则 `/^[a-z0-9]+(?:-[a-z0-9]+)*$/`。

---

## 1. 目标与非目标

**目标**：新增 `file-source.ts`（`<skillDir>/SKILL.md` → `SkillDefinition` + `registerFromDirectory`）；解析失败 warn 跳过，只有同名异义才抛错；三 Skill 原样导出 fixture 做等价单测；生产行为零变化。

**非目标**：不接线（`tools/index.ts`、`agent-flow.ts`、调用点全不动）；只读项目目录（用户目录/rank/`source` 标记是 M4 的事）；
不改提示词一字（fixture 与 TS 常量逐字一致）；不增删工具；不引入 watcher（M5 的事）；不引入插件框架；不动传输层。

---

## 2. `file-source.ts` 设计

### 2.1 放置（比 plan 更强的加法：`loader.ts` 零改动）

`registerFromDirectory` 的全部依赖只是 `SkillRegistry` 接口 + `SkillDefinition` 类型，放 `file-source.ts` 内即可实现，
`loader.ts` 71 行一字不动 → 金丝雀结构证明更硬。若评审坚持 plan 字面，再加一层薄转发 `export { registerFromDirectory } from "./file-source.js"`。

**`ensureRegisteredSkill` 复用方式（不 import，只同构）**：它是 `tools/index.ts` 私有函数且该文件禁碰。
`registerFromDirectory` 复用同一语义两段式：`get` 缺席则 `register`；在席逐字段比对 `version/description/instructions`，不一致抛错
（文案与接线侧同构，前缀 `skill file-source` 标明层级）。

### 2.2 API 签名（同步）

```ts
import type { SkillDefinition } from "./types.js";
import type { SkillRegistry } from "./loader.js";

export interface RegisterFromDirectoryOptions {
  registry?: SkillRegistry;   // 缺省新建；M4 多根复用同一实例的预留点
  onWarn?: (message: string) => void;  // 缺省 console.warn；单测注入捕获
}
export interface RegisterFromDirectoryResult {
  readonly registered: readonly string[];  // ASCII 排序，与注册顺序一致
  readonly skipped: readonly { readonly file: string; readonly reason: string }[];
}
export function registerFromDirectory(dir: string, options?: RegisterFromDirectoryOptions): RegisterFromDirectoryResult;
export function parseSkillMarkdown(raw: string, sourceLabel?: string)
  : { readonly definition: SkillDefinition } | { readonly skipped: string };
```

同步理由：loader 全同步；调用方不需要异步；行数最少。M5 另起 `watcher.ts`，不动本签名。
`skipped` 是 warn 的机器可断言形态，warn 字符串是人读形态，两者同源。

### 2.3 SKILL.md 格式规范

```markdown
---
name: batch
description: "一次批量生成多个页面（……）。"
version: 1
---
## Batch Skill 使用说明
……
```

1. 分隔符：首行 `---`（容 `\r\n`）开头，closing `---` 独立成行；缺失 → `missing YAML frontmatter` 跳过。
2. 前 matter 必含非空 `name + description`，否则跳过。
3. `version` 可选，缺席默认 `1`；在席须正整数，否则 `invalid version` 跳过。
4. 未知字段（`whenToUse` 等）一律忽略——M3 只做等价管道，不接任何策略（与对标有意的差异）。
5. 正文取 closing 后全部字节 → 剥 BOM → `.trim()` → 非空；**不做任何改写**（行尾空格/换行原样保留），等价性就靠这一条。
6. 行尾：fixture 落盘强制 LF。

### 2.4 解析失败清单（reason 即 warn 尾巴，单测可断言）

| 触发 | reason | 对标出处 |
|---|---|---|
| 文件读失败 | `unreadable: <code>` | 读失败忽略思想；整批继续 |
| 无前 matter / closing 缺失 / YAML 非对象 | `missing YAML frontmatter` / `invalid YAML frontmatter` | 原样借用 |
| 缺 `name`/`description`（非字符串/空/全空白） | `frontmatter requires name and description` | 原样借用 |
| `name` 非 kebab-case | `invalid skill name "<name>"` | 原样借用 |
| `version` 非法 | `invalid version "<raw>"` | M3 新增 |
| 正文 trim 后为空 | `empty instructions` | M3 新增 |

唯一抛错：**同名异义** → `skill file-source: registry 中已存在异义 Skill "<name>"（定义不一致），拒绝静默沿用`。

### 2.5 校验分工表

| 校验 | 在哪做 | 来源 |
|---|---|---|
| 非空名/空白名/非空描述/重复名拒绝 | `registry.register`（复用，不复制） | loader 现有 |
| kebab-case | 解析侧新增（loader 自身无此校验，规则借对标） | 对标正则原文 |
| `name/description` 类型 | 解析侧先拦 + 注册侧再拦（双层不打架） | 对标 + 现有 |
| 异义拒绝（三字段比对） | `registerFromDirectory` 内（与接线侧完全一致） | 接线语义同构 |

### 2.6 目录扫描（借 discoverRoot，M3 简化版）

1. `dir` 缺席 → warn + 空结果（M4 用户目录可能不存在，先行兼容）。
2. 只看紧下一层子目录的 `SKILL.md`（大小写敏感）；**根散 `*.md` 本阶段忽略**（与对标有意的差异，注释写明，M4 可扩展）。
3. 候选按完整路径 ASCII 排序（不用 `localeCompare`，跨平台恒定；注册顺序即 manifest 行序，M2 刚锁了定序）。
4. 点项跳过；符号链接跟随读，失败按 S1 跳过。

### 2.7 零依赖论证（yaml 解析手写）

`packages/backend` 与根 `package.json` 均无 `gray-matter`/`js-yaml`/`front-matter`/`yaml` 直接依赖；
lockfile 中的 `js-yaml` 是传递依赖，不能直接 import。M3 的 YAML 子集封闭（键仅 `name/description/version`，值仅单行标量），
手写约 40 行极简解析器：`key: value` 首个冒号切分、双/单引号转义、裸标量、`#` 注释空行跳过；遇块标量/续行/flow 集合 → `invalid YAML frontmatter` 跳过。
配引号/冒号/注释单测锁死。若 M4 需要块标量，M4 再议依赖，M3 不预支。

---

## 3. 三 Skill 导出 fixture 设计

### 3.1 落点：`packages/backend/skills/<name>/SKILL.md`

工作树内既无仓库根 `skills/` 也无 `packages/backend/skills/`，路径是 M3 新定的。选 backend 包内、src 外：
`tsc`/esbuild/`extraResources` 白名单都不扫它，天然"不接线、不进包"。备选 `src/agents/skills/__fixtures__/` 明确否决（`.md` 进 src 会被管线误触）。
需现场确认：`git status` 无冲突；`.gitattributes` 是否需追加 `packages/backend/skills/**/*.md text eol=lf`。

### 3.2 导出规则（逐字一致最高约束）

1. `name`/`description`/`version` 原样；description 做 YAML 双引号转义（`\`→`\\`、`"`→`\"`），其他字符不动；
   description 若含 `\n`（当前三 Skill 均无）则导出失败报错，禁静默压行。
2. 正文 = TS `instructions` 逐字节原样；尾换行策略三文件一致（推荐不加，评审肉眼可 diff，决定写进脚本注释）。
3. 一次性临时脚本从 TS 常量生成，**禁止手抄**。
4. 文件头不加注记（正文一字不能多）；"fixture 不接线"写在 `file-source.ts` 头 + 单测头双处注释。

### 3.3 等价单测四维：name / description / version / instructions 逐项 `assert.equal`（字节级）

用四行分开断言（失败信息好读）。`\r` 出现即失败，天然锁行尾。

---

## 4. 测试用例（`src/agents/skills/file-source.test.ts`，cwd=`packages/backend`）

### TC1 — 正常解析（直测 `parseSkillMarkdown`）

构造 `name: batch` + 双引号中文 description + `version: 1` 正文两节；另测 version 缺席、单引号、`#` 注释空行三变体。
断言：name/description 逐字节相等；缺席 version `=== 1`；三变体全成功。失败 = 解析器标量子集错。

### TC2 — 坏文件 8 连（临时目录 + `onWarn` 捕获）

无 matter / 有名无描述 / 有描述无名 / 空描述 / 非法 version（0/x/1.5）/ 空正文 / 未闭合引号 / 块标量。
断言：`registered` 为空；`skipped.length === 8` 且 reason 命中 §2.4；warn 8 次；无抛错。失败 = fail-open 或口径错。

### TC3 — 非法 name + 异义抛错

`Batch`/`batch_skill`/`" batch "`/`"批量"`/`""` 全进 skipped；`batch-2d`/`a`/`recap` 进 registered 且 ASCII 序；
先注册 TS `BATCH_SKILL` 再扫异义文件 → 抛错（含 `异义 Skill "batch"`）且原定义不受影响。失败 = 正则或拒绝语义错。

### TC4 — 三 Skill 等价性

三 fixture 读字节 → 解析 → 四维 `assert.equal`；`registerFromDirectory(skills/)` 进新 registry，
`registered === ["batch","learning","recap"]` 且 manifest 含三行；同目录再扫一次幂等不抛。
失败：先查导出脚本再查解析器；**禁止改 TS 常量迁就文件**。路径用 `import.meta.url` 解析（层数需现场确认）。

---

## 5. 金丝雀证明（三重）

1. **结构**：diff 仅新增 `file-source.ts` + `file-source.test.ts` + `skills/*/SKILL.md`；`tools/index.ts`、`loader.ts`、`types.ts`、
   三 `definition.ts`、`agent-flow.ts`、`chat-service.ts` 零改动；`grep "backend/skills" packages/backend/src` 为空。
2. **单测**：`npm test` 全绿 + `node scripts/test.mjs smoke` 全绿。
3. **录制零漂移**：全绿即证明；漂移 = 发送字节泄漏，打回。

---

## 6. 回滚（小于 15 分钟）

删 `file-source.ts` + `file-source.test.ts` + `skills/` 整目录（+ 可选的 loader 薄转发 revert + `.gitattributes` revert），smoke 全绿即完成。
fixture 从未被生产读取，无数据迁移问题。

---

## 7. 执行清单（3 天）与需现场确认清单

| 时段 | 事项 | 产出 |
|---|---|---|
| Day1 上午 | 解析核 + TC1/TC2 | 解析单测绿 |
| Day1 下午 | `registerFromDirectory` + TC3 | 注册单测绿 |
| Day2 上午 | 临时脚本生成三 fixture + TC4 | 等价单测绿 |
| Day2 下午 | 金丝雀三重 + 行尾确认 | smoke 全绿 |
| Day3 上午 | 评审 diff、注释、归档 | M3 出口达成 |

需现场确认：fixture 落点（根 `skills/` 备选）；`.gitattributes` 现状；TC4 相对层数；尾换行策略；`run-tests.ts` 对新文件的发现规则；对标 `parseYaml` 实现（未深读，不影响零依赖结论）。
