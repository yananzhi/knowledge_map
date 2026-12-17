# Skill ID / 展示名分离 — 设计（2026-09-18）

## 需求（用户原话口径）

> 自己生成 Skill ID，Skill ID 符合所有规则；自己做映射 Skill ID → Skill Name；
> Skill Name 可以让用户编辑，中文或啥都行；**不要把限制搞到用户可以操作的地方**。

## 现状（为什么现在中文会被吞）

- `name` 一个字段同时承担三件事：① 磁盘目录名（`data/{userId}/skills/<name>/SKILL.md`）
  ② frontmatter 标识 ③ 用户界面上看到的"名字"。
- 前端 `toKebabCase` 把非 `[a-z0-9-]` 全折叠成 `-` ⇒ 输入「分数练习」直接变空字符串。
- 后端闸 2 复用 `KEBAB_CASE_NAME`（`file-source.ts:19`），它同时是**路径穿越白名单**。

## 方案：加一个可选 `title`，把"给人看的名"和"给系统用的 ID"拆开

```yaml
---
name: fraction-quiz     # Skill ID：服务端自动生成，kebab-case（现有全部规则不变）
title: 分数练习          # 展示名：用户随便写（中文/空格/emoji），可缺席
description: "..."
version: 1
---
正文…
```

- `title` 缺席 ⇒ 展示名回落为 `name` ⇒ **完全向后兼容，老文件零迁移**。
- `title` **不进 manifest、不进 system prompt** ⇒ 模型侧字节零变化，不碰选路基线与
  `recorded-responses.json`（并行 session 的 `user-skill-execution` 断言里的
  `- testskill: …` 行保持逐字节一致）。
- `title` 只进 list/read 响应 + UI。

## ID 生成（用户不用管，服务端负责）

`slugifySkillId(title)`：小写 + 非 `[a-z0-9]` 折叠 `-` + 去首尾/连续 `-`；
纯中文/emoji ⇒ 空 ⇒ base = `skill`；再 `base` → `base-2` → `base-3`… 取第一个
不撞（内置名 ∪ 现有用户目录）的。**不引依赖**（不做拼音转换）。
用户写什么都行，生成的 ID 一定满足 `KEBAB_CASE_NAME` 与文件名安全。

## 契约

| 端点 | 变更 |
|---|---|
| `GET /api/skills/:userId` | 每项多返回 `title`（已回落解析后的展示名，恒非空） |
| `GET /api/skills/:userId/:name` | 同上（`name` 仍是 ID） |
| `POST /api/skills/:userId` | body 改 `{ title, raw }`；服务端生成 ID 并**盖章**写进 frontmatter `name`。保留 `{ name, raw }` 老口径（向后兼容） |
| `PUT /api/skills/:userId/:name` | `:name` = ID 不可改；`title` 自由改（**这就是"改名"**，不再走删+建） |

## 前端

- 编辑器第一字段「名称」= 自由文本（任意字符，**去掉 toKebabCase**），下方一行灰色只读「ID：xxx（自动生成）」。
- 列表行主显示 title，ID 作次要小字。
- `skills-helpers.ts`：`SkillDraft` 从 `{name}` 改 `{id, title}`；`validateDraft` 不再校验 kebab。

## 版本/兼容判断（为什么不加 migrator）

- SKILL.md **不在** `CLAUDE.md` 列的版本化数据（node/map/config/mastery）里；
  新字段**可选**、缺席即回落 ⇒ 不需要 `CURRENT_DATA_VERSION` 递增与 migrate。
- 用户 Skill **不进 ZIP**（M10 决策 D6）⇒ 不需要 `CURRENT_FORMAT_VERSION` 递增。

## 分期

1. **Stage 1（后端）✅**：`SkillManifest.title?` + 解析（`file-source.ts`）+ `skill-id.ts`
   （slugify/uniquify/displayName）+ `withSkillId()` 盖章 + `listSkills`/`readSkill` 返回 `title`
   + `createSkill` 支持按 title 生成 ID + 路由 POST 收 `{title, raw}`（老 `{name, raw}` 保留）。
   - 测试：`skill-id.test.ts`(8) + `skills-service.test.ts` 新增 7 条 + 既有 37 条全绿 = **52 pass**；
     **全后端 mock 2912 tests / 0 fail**；`tsc --noEmit` 干净。**纯增量**：前端仍走老 `{name, raw}`。
   - 中途踩到的点：`writeSkill`（PUT）**不**盖章 ID —— 「URL 名 == frontmatter 名」是既有文档+测试
     守着的守卫，不能偷偷替客户端改写。故**新建**由服务端盖 ID，**编辑**由前端带上已知 ID。
2. **Stage 2（前端）✅**：删除 `toKebabCase` / `SKILL_NAME_RE`（kebab 规则彻底离开用户操作面）；
   `SkillDraft` 改 `{id, title, description, instructions}`；`validateDraft` 只查非空/长度；
   `buildSkillMarkdown`：`id` 空（新建）**不写 `name:`**、非空（编辑）写上既有 ID；
   编辑器第一字段改「名称」自由文本 + 下方灰色 `ID：xxx`（新建态显示「保存后自动生成」）；
   列表行主显示 `title`、ID 作灰色小字；`apiCreateSkill` 改发 `{title, raw}`；
   i18n 三语加 `namePlaceholder`/`idLine`/`idPending`，删 `nameAutoFixed`，重写 `nameHint`。
3. **Stage 3（验证）✅**：真机验收 **14/14 PASS**（一次性过程脚本，未入库）——
   中文名「分数练习 🎯」→ 服务端生成 ID `skill` → 盘上 frontmatter 实测：
   ```yaml
   name: skill
   title: "分数练习 🎯"
   ```
   改展示名为「分数闯关」→ ID 不变、文件仍在 `skills/skill/`；收尾删除无残留。
