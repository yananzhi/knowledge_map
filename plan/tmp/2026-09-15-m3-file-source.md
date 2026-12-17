# M3 归档：Skill 文件源 loader（2026-09-15，加法，不接线）

> 权威输入：`docs/全面skill化/4. 基础设施详细设计/M3-文件源loader详细设计.md`（下称"设计"）+ plan §0（金丝雀）§5（M3 原文）。
> 前置：M0 结论 A、M1（`029f8bc`）、M2 定序锁（`a637474`）均已合入。开工前工作树干净，HEAD = `3d42e18`（task-batch flake 修复后）。

---

## 1. 结论

M3 按设计落地，**零生产接线**：新增 `skills/file-source.ts`（解析 + 扫描 + 注册）、`file-source.test.ts`（TC1–TC4）、
三份 `skills/*/SKILL.md` fixture。**`loader.ts` / `tools/index.ts` / `types.ts` / 三 `definition.ts` / `agent-flow.ts` /
`chat-service.ts` 全部零改动**（`git diff --name-only` 为空；本阶段比 plan 原文更硬的加法——设计 §2.1 的"loader.ts 零改动"选项）。

## 2. 交付清单

| 文件 | 说明 |
|---|---|
| `packages/backend/src/agents/skills/file-source.ts`（新增） | `parseSkillMarkdown` + `registerFromDirectory`；手写 YAML 子集（零依赖）；同名异义唯一抛错 |
| `packages/backend/src/agents/skills/file-source.test.ts`（新增，15 用例） | TC1 正常解析 / TC2 坏文件 8 连 fail-open / TC3 name 校验 + 异义拒绝 / TC4 三 Skill 等价性 |
| `packages/backend/skills/batch/SKILL.md` | fixture（不接线），由 TS 常量导出 |
| `packages/backend/skills/learning/SKILL.md` | 同上 |
| `packages/backend/skills/recap/SKILL.md` | 同上 |

fixture 导出物（临时脚本生成后删除，一次性；**禁止手抄**）：

| fixture | bytes | sha256 | 尾换行 | CR |
|---|---|---|---|---|
| `skills/batch/SKILL.md` | 4628 | `83fdf02533f2559e5273b8a5a67f1cab0d3ef2518e4ba4976814d187af7df0f4` | 无 | 0 |
| `skills/learning/SKILL.md` | 7286 | `2ea7170d2b7fc1fed17d0dabc66389537f2b3caba5a26a443270d8f8abb711c4` | 无 | 0 |
| `skills/recap/SKILL.md` | 1290 | `1fe0797866c87fbc2938dfe91248f0a6bef480a87a4a896f98b4e99106686398` | 无 | 0 |

导出规则（写进归档以免丢失）：`---\nname: <name>\ndescription: "<YAML 双引号转义，只有 \\ 与 \" >"\nversion: <n>\n---\n<instructions 逐字节>`
——**文件末尾不加多余换行**（以 instructions 最后一个字节结尾）；导出前断言 `instructions === instructions.trim()`、
不含 `\r`、description 不含换行/控制字符（任一不满足即报错，禁静默压行）。

## 3. 金丝雀三重

### 3.1 结构

```
$ git status --porcelain
?? packages/backend/skills/
?? packages/backend/src/agents/skills/file-source.test.ts
?? packages/backend/src/agents/skills/file-source.ts
$ git diff --name-only
(空)
$ grep -r "backend/skills" packages/backend/src   # 计数
0
```

- 生产 diff 为空（**没有任何已跟踪文件被改**）；新增仅 2 个 ts 文件 + 3 个 md fixture。
- `grep "backend/skills"` = 0：连注释里的字面路径都已改写（避免 canary grep 误报）；生产代码对 fixture 目录零引用。
- fixture 落点在 `packages/backend/skills/`（backend 包根、`src` 外）：`tsc`（`include: ["src"]`）、esbuild bundle（entry `src/index.ts`）、
  `electron-builder.yml` 的 node_modules 白名单都不扫它 → 天然"不接线、不进包"。

### 3.2 单测

| 命令 | 结果 |
|---|---|
| `node --import tsx --test src/agents/skills/file-source.test.ts` | pass 15 / fail 0 |
| 全量编译 `shared` + `backend` + `frontend`（Node v20.19.1） | 三包 exit 0 |
| `node scripts/test.mjs smoke` | **PASS**（shared / backend:manifest / frontend:manifest / electron / audit 全 PASS，TOTAL 158.6s） |
| `node scripts/test.mjs backend`（= `npm test` 全量 mock） | **PASS**：`tests 2714 / pass 2714 / fail 0`（438.9s；M2 时为 2694 → 新增 20 例含本阶段 15 例） |

### 3.3 录制零漂移

本阶段无生产接线、无提示词改动、无工具增删；全绿即证明。`recorded-responses.json` 零变化（`git status` 无相关条目）。

## 4. 设计 §7「需现场确认」逐条核对

| 确认项 | 现场结论 |
|---|---|
| fixture 落点（根 `skills/` 备选） | 采用 `packages/backend/skills/`（设计 §3.1 首选）。理由：src 外、不进 tsc/esbuild/打包白名单；根 `skills/` 作为 M4 项目根的备选保留（M4 接线时若改根，只需改调用方传的 dir） |
| `.gitattributes` 现状 | **无需追加**：已有通用 `*.md text eol=lf` 规则覆盖 `skills/**/*.md`；`core.autocrlf=false`，工作树实测 3 文件 CR=0 |
| TC4 相对层数 | 3 层：`src/agents/skills/` → `../../../skills` = backend 包根（实测通过） |
| 尾换行策略 | **不加**（三文件一致，实测 `endsWithNewline=false`）；解析侧 body `trim()` 两端空白，故尾换行不影响解析，少一层不可见差异 |
| `run-tests.ts` 对新文件的发现规则 | 命中：mock scope 的 `src/agents` 深度上限 2，`src/agents/skills/*.test.ts` 恰在深度 2（与既有 `loader.test.ts` 同层，实测已被 `npm test` 执行） |
| 对标 `parseYaml` 实现 | 未深读，不影响零依赖结论：`packages/backend` 与根 `package.json` 均无 `gray-matter/js-yaml/front-matter/yaml` 直接依赖（lockfile 里的 `js-yaml` 是传递依赖，不可直接 import） |

## 5. 命令与结果（逐条实测）

| 命令 | 结果 |
|---|---|
| `node --import tsx --test src/agents/skills/file-source.test.ts` | pass 15 / fail 0 |
| 全量编译（shared + backend + frontend，Node v20.19.1） | 三包 exit 0 |
| `node scripts/test.mjs smoke` | PASS（TOTAL 158.6s，5 项全 PASS） |
| `node scripts/test.mjs backend` | PASS（2714 / 2714，438.9s） |

## 6. 设计未覆盖处的解释决定（评审重点）

设计把行为写得很细，但下列 7 处未明确；实现时按"fail-open + 不猜 + 可断言"取舍，逐条记明：

1. **等价的 `registered` 语义**：已在席且三字段一致的 Skill，重复扫描时**仍计入 `registered`**（幂等不抛）。
   依据：设计 §2.2 注释"与注册顺序一致" + M4 §2.1 把 `registered` 定义为"赢家名表（最终顺序，与 `list()` 名序一致）"。
2. **正文不做行尾归一**：正文按 closing `---` 后的**字节切片**取，CRLF 文件的正文会保留 `\r`（设计 §2.3.5"不做任何改写"）。
   代价与兜底：TC1 显式断言 `\r` 保留行为；TC4 断言 fixture 无 `\r` + 与 TS 常量逐字节相等，等价性由测试兜底。
3. **空名 reason 口径**：`name: ""` 走 `frontmatter requires name and description`（非 `invalid skill name`），
   与设计 §2.4 表格"缺 name/description（非字符串/空/全空白）"一致；`" batch "`/`Batch`/`batch_skill`/`"批量"` 走
   `invalid skill name "<解析后的名字>"`（引号内原字节，不 trim）。
4. **重复键**：frontmatter 内同键出现两次 → `invalid YAML frontmatter`（拒绝歧义，而非"后者覆盖"）。设计未覆盖。
5. **目录缺席**：只 warn、**不产生 `skipped` 条目**（`skipped` 以文件为单位）。M4 §2.2 会补
   `root missing or unreadable: <dir>` 形式的 skipped，属 M4 的工作。
6. **候选判定**：只认"紧下一层且 `statSync().isDirectory()` 为真"的目录（跟随符号链接），其下必须有 `SKILL.md`；
   根散 `*.md`、无 `SKILL.md` 的子目录一律**静默**跳过（无 warn、无 skipped）。
7. **`parseSkillMarkdown(raw, sourceLabel?)` 的 `sourceLabel` 当前不被消费**：reason 是固定口径字符串，
   路径由 `registerFromDirectory` 在 warn 里拼；保留该参数是为了调用点自文档化与 M4/M5 复用（设计签名如此）。

## 7. 明确未做（非目标）

- 不接线：`tools/index.ts`、`agent-flow.ts`、`chat-service.ts` 全未动；`createAgentTools` 调用形状未变。
- 只读项目目录（backend 包根 `skills/`）；用户目录 / 多根 / rank / 跨用户隔离 = M4；watcher = M5。
- 不改提示词一字（fixture 与 TS 常量逐字节一致，TC4 锁死）；不增删工具；不动传输层。
- 未把新测试加进 `scripts/smoke.manifest.json`（不在三件套范围；新用例默认落 Smoke Slow，`pre-commit` 覆盖）。

## 8. 回滚（< 15 分钟）

删 `packages/backend/skills/` 整目录 + `file-source.ts` + `file-source.test.ts`（无生产引用、无接线残留），
`node scripts/test.mjs smoke` 全绿即完成。fixture 从未被生产读取，无数据迁移问题。

## 9. 交 M4 的入口点

- `registerFromDirectory(dir, { registry?, onWarn? })` 的 `registry?` 与 `onWarn?` 就是 M4 多根复用/告警捕获的入口。
- 项目根路径 = `packages/backend/skills`（相对 backend 包解析）；用户根 = `join(dataDir, userId, "skills")`（M4 §3）。
- 扫描器内部结构（`isDirectory` / ASCII 排序 / `SKILL.md` 大小写敏感 / 点项跳过 / symlink 跟随）原样可复用于多根。
