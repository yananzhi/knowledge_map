# M10-UI 用户 Skill 的操作设计与界面设计（评审稿）

> **实现状态（2026-09-19 核对，以代码为准）：✅ 主体已实现（代码按本文 2026-09-18 变更记录执行）。** `SkillsPanel` + `SkillEditorModal`（portal）+ `skills-helpers.ts`（已删 kebab、改 `{id,title}`）+ 双端入口 + 「用对话创建」全在。
> 被变更记录推翻（以代码为准）：内置段只读 + 「复制为我的」未实现；Skill 管理移出设置面板；Skill ID/展示名分离。
> 未实现：K6 导出提示（`exportNote` 键未接线）；弹框关闭后焦点归还；部分 UI 测试缺口（409 文案/未保存确认/移动端全屏/Tab 插空格等）。

> 上游：[`../5. 基础设施plan_2.md`](../5.%20基础设施plan_2.md) §6（M10）与 §12（决策 D5/D6）；
> 后端/服务/路由/安全契约见同目录 [`M10-用户Skill管理详细设计.md`](M10-用户Skill管理详细设计.md)（分工：那份管"数据怎么存取、接口长什么样"；**本文管"用户怎么操作、屏幕上长什么样"**）。
>
> **本文是评审稿**：§9 列出需要你拍板的 9 个决策点（D1–D9），其余章节给出可执行的默认方案。
>
> ---
> **变更记录（2026-09-18，已实现）** —— 与下文原设计不一致之处，以本节为准：
>
> 1. **弹框定位修复**：§4.1 的 Modal 方案把弹框留在 `SettingsPanel` 子树内，而 §1.1 已记录面板根节点带
>    `transform` —— transform 会让它成为后代 `position: fixed` 的**包含块**，于是弹框按 380px 面板居中，而不是按视口。
>    实测 1440×900：弹框 `x=-62`（视口宽 1440 时应为 `x=420`），左侧 62px 出屏，名称输入框左边缘在 `x=-42`。
>    修法：`SkillEditorModal` 用 `createPortal` 挂到 `document.body`（遮罩与"未保存"二次确认一起搬）。
>    **教训：给祖先加 transform，等于给所有后代 `position: fixed` 换包含块**——弹框类组件不得内联渲染在带
>    transform 的容器里（§1.1 记了 transform，却漏了它对 fixed 后代的这层影响）。
> 2. **推翻 D3**：内置 Skill 不进列表，「复制为我的」入口一并移除 —— 内置措辞不向用户暴露，用户只能自建。
>    受影响处：D3、D1 建议里的替代路径、§4.1 列表 mock 的内置行、§6 `settings.skills.empty` /
>    `conflictBuiltin` 文案、TC-UI-M10-3/5。**后端内置保护未变**（同名仍拒绝，`shadowedByBuiltin` 提示保留）。
>    回归：`SkillsSection.test.tsx`（含「内置不进列表」「弹框不得留在 transform 子树内」两条）。
> 3. **Skill 管理从设置面板移出 → 左侧栏独立面板**：新增 `SkillsPanel`（桌面 380px 左抽屉、`pinned` 时停靠推挤中间区，
>    与 我的画像 / 学习计划 / 历史管理 同族；移动端全屏），左栏新增「Skill 管理」按钮，移动端进「更多」操作表。
>    因此 §4.1「设置面板内列表」这一落点作废（下文 §4.1/§4.2 wireframe 里 Skill 区块仍画在设置页，仅作历史）。
>    代码：`components/SkillsPanel/`（面板壳 + 内容体 + 编辑器 + helpers 全部迁入，设置页不再引用）。
> 4. **推翻 D4/D5：拆出「Skill ID」与「展示名」** —— 用户起的名字不再受 kebab 规则约束（可中文/空格/emoji），
>    ID 由系统生成。落法：frontmatter 加**可选** `title`（展示名，任意字符），`name` 仍是自动生成的
>    **Skill ID**（kebab，同时是目录名与路径穿越白名单，规则与安全边界原封不动）。
>    - `title` 缺席 ⇒ 展示名回落 ID ⇒ **老文件零迁移**；`title` **不进 manifest / 不进 system prompt**
>      ⇒ 模型侧字节与拆分前完全一致（不碰选路基线与录制）。
>    - ID 生成：`skill-id.ts` 的 `slugifySkillId`（纯中文 → 落 `skill`）+ `uniqueSkillId`（避开内置名与既有目录）。
>    - 契约：`POST {title, raw}`（服务端盖章 `name`）；`PUT` 的 `:name` 是 ID 不可改，**改展示名 = 改 `title`**
>      ⇒ **D5「改名 = 删 + 建」作废**，不再需要那个迂回。
>    - 前端彻底不持有 kebab 规则：删掉 `toKebabCase`（旧实现会把「分数练习」整个吞成空串）。
>    - 结论一句：**限制从"用户操作的地方"移到了"系统内部"**（正是本轮诉求）。
>    - 设计/分期见 `plan/tmp/2026-09-18-skill-id-name-split.md`；真机验收 14/14（一次性过程脚本，未入库）。

---

## 0. 本文范围

| 在范围内 | 不在范围内 |
|---|---|
| 用户建/看/改/删 Skill 的**操作全流程** | Skill 文件怎么解析（M3 已完成） |
| 屏幕上长什么样（wireframe、组件拆分、视觉规格） | rank/覆盖怎么裁决（M4 已完成） |
| 校验与错误反馈、生效语义的表达 | 热加载怎么实现（M5 已完成） |
| i18n 文案、组件级测试用例 | 后端接口字段定义（见 M10 详细设计） |

---

## 1. 设计约束（全部来自现有代码，不是我的偏好）

> 这一节的作用：**让设计长在项目已有的组件语言上**。任何一条被违反，方案就落不了地。

### 1.1 设置面板是 380px 侧栏（桌面）/ 全屏 sheet（移动）

`packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx:683-706`：

```tsx
width: isMobile ? "100%" : 380,        // ← 桌面只有 380px
left: isMobile ? undefined : 48,
top: isMobile ? undefined : pinned ? 0 : 32,
transform: open ? (isMobile ? "translateY(0)" : "translateX(0)")
                : isMobile ? "translateY(100%)" : "translateX(calc(-100% - 48px))",
```

**同类面板宽度实测**：`SettingsPanel` 380、`ProfilePanel:177` 380、`HistoryPanel:250` 380、`LearningPlanPanel:375` 400。
**含义**：面板内可用正文宽度 ≈ `380 - 32(padding) = 348px`。**此处放一个 Markdown 指令编辑器会非常挤**——这是 §4 方案取舍的根因。

### 1.2 已有"列表 ↔ 表单"视图切换范式（可直接复用）

`SettingsPanel.tsx:40-46`：

```tsx
type ViewState = "list" | "edit" | "add" | "preset-select";
const [view, setView] = useState<ViewState>("list");
```

配套的两件事也已成型：
- **标题随视图变**（`:720`）：`view === "list" ? t("settings.title") : view === "add" ? t("settings.addLlmConfig") : ...`
- **非 list 视图显示"返回"按钮**（`:723-737`），点击 `setView("list")` + 重新加载。

### 1.3 全前端**没有 `<textarea>` 先例**（这是新词汇）

`grep -n "<textarea" packages/frontend/src` → **零命中**。现有输入控件只有 `<input>`（配置名、API Key 等）。
**含义**：Skill 指令正文是多行长文本，本项目**首次**引入多行编辑器。因此必须在设计里明确它的尺寸、滚动、等宽字体、Tab 行为——没有既有约定可抄。

### 1.4 模态是更宽的容器，且 z-index 阶梯已存在

| 组件 | 宽度 | z-index |
|---|---|---|
| `SettingsPanel` 遮罩 / 面板 | 380（桌面） | 100 / 101 |
| `PrivacyPolicy:43-59` | `isMobile ? "100%" : 600` | **200 / 201** |
| `ImportModal:125` | `maxWidth: isMobile ? undefined : 520` | — |
| `HistoryPanel:428`（嵌套确认） | — | 428 |

**含义**：若编辑器另开模态，z-index 必须 **≥ 200** 才能盖在设置面板（101）之上；`PrivacyPolicy` 的 600px 宽是现成的、"宽内容"先例。

### 1.5 i18n 是三语言 + `{{var}}` 插值

`packages/frontend/src/i18n/{zh-CN,zh-TW,en-US}.json`，命名空间扁平。
现成可复用键：`common.loading/cancel/save/delete/confirm/close/back`、`settings.edit/delete/saveSuccess/saveFailed/deleteConfirm`（`deleteConfirm` 形如 `确定删除 LLM 配置 "{{name}}"？`）。
**含义**：新增 `settings.skills*` 命名空间，**三份语言文件都要加**，否则 `zh-TW`/`en-US` 会退化成 key 原文。

### 1.6 双布局由 `useIsMobile()` 驱动，两套都要检查

`SettingsPanel` 本身两端共用（`isMobile` 分支只改宽度/位移方向），由 `SharedOverlays.tsx:220` 在两种 Layout 下渲染。
**含义**：本设计的 UI 改动**同时影响桌面与移动**，移动端全屏 sheet 反而给了编辑器更大空间（见 §4）。

### 1.7 ⚠️ 安全前提：内置 Skill **不可被覆盖**（决定整个产品形态）

`packages/backend/src/agents/skills/file-source.ts:183-189`：

```ts
    if (sourceOf(existing) === "ts-builtin") {
      winners.delete(name);
      const reason = `protected builtin skill "${name}"`;
      skipped.push({ file: winner.file, reason });
      warn(`skill file-source: skipped ${winner.file}: ${reason}`);
      continue;
    }
```

而 `agent-flow.ts:546-556` 是**先注册 TS 常量**、再 `registerFromDirectories` 读文件。
⇒ **用户写一个同名 `batch/SKILL.md` 不会生效，会被静默跳过（只留一条 warn）。**

**这是一个必须让你知道的产品事实（详见 §9 决策 D1）**：

- 你想的"用户可定制自己的 Skill（**改措辞**、开/关、加私有）"里，**"改内置的措辞"目前做不到**。
- 更严重的是：**项目自己的三个内置 Skill 也改不动** —— `packages/backend/skills/{batch,learning,recap}/SKILL.md`
  目前是**字节等价的 fixture**（只用于 M3 的等价单测），**改它们不影响运行**，因为 TS 常量优先且受保护。
  ⇒ **"改 Skill 不用发版"这句话，对现有三个 Skill 还不成立**；只有**新名字**的 Skill 才真的走文件生效。
- 这对"大动作阶段：人为拆分和优化系统的 Skill"是**前置阻塞**：拆出来的新 Skill 没问题，
  但要**调整现有三个 Skill 的措辞**必须改 TS 并发版，除非放开保护。

### 1.8 其他硬约束

- 用户 Skill 文本**就是提示词**，写入即注入 ⇒ 长度上限 + 保存前回显确认（M10 详细设计 §3）。
- 热加载语义是 **"下一轮对话生效"**，不是"立即生效"（`skills/watcher.ts` + `agent-flow.ts:571`）。
- 样式全部是**内联 style 对象**，标题靠 `fontWeight: 600` + `fontSize: 14`，分隔靠硬编码 `#e0e0e0`。

---

## 2. 信息架构

### 2.1 Skill 在用户眼里的分类

用户不需要理解 `ts-builtin / project-file / user-file` 三个术语。界面上翻译成两类 + 一个状态：

| 界面分类 | 后端 source/rank | 用户能做什么 |
|---|---|---|
| **内置** | `ts-builtin`（rank 0） | 只读；可**「复制为我的」** |
| **我的** | `user-file`（rank 100） | 编辑 / 删除 / 新建 |
| 项目级（`project-file`，rank 200） | — | **默认不展示**（对终端用户无意义；若展示则只读） |
| 状态徽章：**「被内置占用」** | 用户文件与内置同名 ⇒ 已 skipped | 显示警示 + 引导改名（§3.5） |

### 2.2 列表行要展示的字段（每条 Skill）

```
┌────────────────────────────────────────────────────┐
│ 分数练习生成            [我的]              [⋯]     │  ← 名字 + 来源徽章 + 操作
│ 用户说"出三套分数练习"时用，逐题带解析               │  ← description（1 行省略）
│ 生效中 · 改动下一轮对话生效                          │  ← 生效状态 + 时机提示
└────────────────────────────────────────────────────┘
```

- **名字**：`manifest.name`（kebab-case，如 `fraction-quiz`）。界面上给一个人类可读标题吗？**不给**——名字是模型选路的一部分，展示的就是真名（§9 决策 D4）。
- **description 必须原样展示**：因为**这一行就是模型判断"何时用"的全部依据**（`loader.ts:84-86` 把它渲染成 `- name: description`）。UI 要显式告诉用户这一点。
- **生效状态**：`生效中` / `未生效（被内置占用）` / `未生效（同名被更高级覆盖）`。

---

## 3. 操作设计

### 3.1 操作全集

| # | 操作 | 入口 | 前置 | 结果 | 需要确认？ |
|---|---|---|---|---|---|
| O1 | 浏览列表 | 设置 → 「Skill」区 | — | 列表（内置 + 我的） | 否 |
| O2 | 查看详情 | 点行 | — | 只读详情（含完整指令） | 否 |
| O3 | **新建** | 列表底部「新建 Skill」 | — | 空白编辑器 | 否 |
| O4 | **编辑** | 行内 `⋯` → 编辑 | 仅「我的」 | 编辑器（带原值） | 否 |
| O5 | **删除** | 行内 `⋯` → 删除 | 仅「我的」 | 行消失 + toast | **是**（二次确认） |
| O6 | **复制为我的** | 行内 `⋯` → 复制 | 内置行 | 编辑器（预填内置内容 + 名字加后缀） | 否 |
| O7 | 校验 | 编辑器保存时 | — | 通过则保存；不过则字段级报错 | 否 |
| O8 | 放弃未保存改动 | 编辑器返回/Esc | 有改动 | 丢弃 | **是**（若已改） |

**明确不做**（避免范围蔓延，见 §9 D8）：开关/禁用、导入导出、试运行、版本历史、分享。

### 3.2 关键流程时序

#### 流程 A：新建（O3 → O7）

```
用户点「新建 Skill」
   │
   ▼
编辑器打开，三字段全空，保存按钮 disabled
   │
   ├─ 用户填 name（实时转小写 + 非法字符实时提示）
   ├─ 用户填 description（显示字数计数 + 提示"模型靠这句话决定何时用"）
   └─ 用户填 instructions（等宽字体，多行）
   │
   ▼ 点「保存」
前端预校验（快、即时反馈）
   ├─ name 空 / 非 kebab-case      → 字段级红字，**不发请求**
   ├─ description 空                → 同上
   ├─ instructions 空               → 同上
   └─ name 与既有「我的」重名       → 提示"将覆盖同名 Skill" + 二次确认
   │
   ▼ 通过 → PUT /api/skills/:userId/:name
后端权威校验（复用 parseSkillMarkdown）
   ├─ 400（非法内容）→ 顶部错误条 + 保留用户输入（**绝不丢草稿**）
   ├─ 409（与内置同名）→ 特殊文案："该名字是内置 Skill，无法占用。请改名，或用内置行上的「复制为我的」"
   └─ 200 → 关闭编辑器 → 列表刷新 → toast：**"已保存，下一轮对话生效"**
```

#### 流程 B：编辑（O4）

```
点行内 ⋯ → 「编辑」
   │
   ▼
编辑器预填 name（**只读**） / description / instructions
   │
   ▼ 修改 → 点「保存」 → 同流程 A 的校验链
   │
   ▼ 成功 → toast "已保存，下一轮对话生效"
   │
   └─ 若中途点返回/Esc 且内容有改动 → 二次确认"放弃未保存的修改？"
```

> **为什么编辑时 name 只读**：name 是文件路径（`data/{userId}/skills/{name}/SKILL.md`）+ 模型选路标识，
> 改名 = 删旧建新。为降低复杂度，v1 改名走"删除 + 新建"（§9 D5）。

#### 流程 C：删除（O5）

```
点行内 ⋯ → 「删除」
   │
   ▼
行内二次确认（复用 SettingsPanel.tsx:1596-1620 的 deleteTarget 内联块范式）
  文案：确定删除 Skill "{{name}}"？模型将不再按它行事。此操作不可恢复。
   │
   ├─ 取消 → 关闭确认
   └─ 确认 → DELETE /api/skills/:userId/:name
              ├─ 403（内置）→ 不可能到达（入口已隐藏），仍处理并报错
              ├─ 404（已被别处删）→ 刷新列表 + toast "该 Skill 已不存在"
              └─ 200 → 行消失 + toast "已删除，下一轮对话生效"
```

#### 流程 D：复制内置为我的（O6）—— **这是"定制系统 Skill"的主入口**

```
内置行 → ⋯ → 「复制为我的」
   │
   ▼
编辑器打开，预填：
   name:         batch-copy        ← 原名 + "-copy"（若已存在则 -copy-2、-copy-3…）
   description:  <内置描述原样>
   instructions: <内置指令原样>
   │
   ▼ 用户改名（必改：与内置同名会被拒）→ 保存
   │
   ▼ 列表出现新的「我的」条目
```

**为什么必须有这个入口**：既然内置不可覆盖（§1.7），用户"想改内置"的唯一可行路径就是**复制一份改**。
没有这个入口，用户面对内置行只能干看。

#### 流程 E：同名冲突的呈现（§2.1 的「被内置占用」）

```
场景：用户手写了 data/{userId}/skills/batch/SKILL.md（与内置同名）
   │
   ▼ 下一轮对话时 registerFromDirectories 跳过它（file-source.ts:185-188 + warn）
   │
   ▼ 列表里该行显示为：
┌────────────────────────────────────────────────────┐
│ batch                    [我的]  ⚠️ 未生效          │
│ （内置 Skill 占用此名字，你的文件被忽略）             │
│ 建议：改名，或删除。                          [删除] │
└────────────────────────────────────────────────────┘
```

> **数据来源（两个字段都要读，不能只看一个）**：`registerFromDirectories` 返回的
> `skipped: [{file, reason}]` 与 `superseded[]`（见 `file-source.ts:50-54 / 72-76 / 210-222`）。
> ⚠️ **`superseded` 单独不足以判断"没生效"**：内置保护走的是**另一条分支**——
> 内置不在 candidates 里，它压根没参与同名裁决，所以那种情况下 `superseded` **为空**，
> 只有 `skipped` 里有一条 reason = `protected builtin skill "batch"`（`file-source.ts:185-188`）。
> 这一点由 [`M10-用户Skill管理详细设计.md`](M10-用户Skill管理详细设计.md) §0.4 专门论证并给了走查例子；
> **服务层要把两者映射成一个 `effective` 布尔 + 一个 `reason` 文案**（接口见那份文档 §2.1）。
> **这份数据后端已经有，只是没人读它、也没人暴露出来。**

### 3.3 校验分层

| 层 | 时机 | 查什么 | 失败表现 |
|---|---|---|---|
| 前端预校验 | 输入时 / 点保存 | name 非空且 kebab-case、**非 Windows 保留设备名**、description 非空、instructions 非空、长度上限 | 字段下方红字；保存按钮 disabled |
| 后端权威校验 | 保存请求 | `parseSkillMarkdown` 全套（`file-source.ts:260`）：frontmatter 可解析、name/description 非空、`KEBAB_CASE_NAME`、正文非空、版本号合法 | 400 + issue 列表 |
| 冲突校验 | 保存请求 | 与内置同名 ⇒ 409 | 专用文案引导改名/复制 |

**原则**：前端预校验只为"少一次往返"，**后端是唯一权威**（前端校验不得被当作安全边界）。

**Windows 保留设备名**：`con` / `nul` / `aux` / `prn` / `com1`…`com9` / `lpt1`…`lpt9` 都是**合法 kebab 形态**，
`KEBAB_CASE_NAME` **拦不住**，但在 Windows 上会导致 `mkdir` 失败或产生怪路径
（[`M10-用户Skill管理详细设计.md`](M10-用户Skill管理详细设计.md) §9 第 4 条把它列为**已知盲点**）。
⇒ 本设计在**前端预校验**加一条黑名单给出友好文案（如 `"con" 是系统保留名，请换一个`），
同时请后端补同名黑名单（是否补由那份文档的 §9 实测后决定）。

### 3.4 "生效语义"怎么让用户理解

这是本设计最容易做错的地方——用户会以为保存完立刻生效。

三处一致表达：

1. **toast**：`已保存，下一轮对话生效`（不用"保存成功"，要把时机说出来）
2. **编辑器内的常驻提示**（`instructions` 字段上方一行灰字）：
   `这段文字会在该 Skill 被激活时交给模型。改动在你**下一句话**时生效。`
3. **列表行的生效状态**：`生效中 · 改动下一轮对话生效`

### 3.5 空态与边界态

| 状态 | 呈现 |
|---|---|
| 无「我的」Skill | 内置列表下方空态卡：`你还没有自己的 Skill。可以「新建」，或在上面任一内置 Skill 上选「复制为我的」改一份。` |
| 用户 skills 目录缺席 | **不报错**（`file-source.ts:243-252` 的"常态缺席"语义）⇒ 与空态同形 |
| 保存中 | 保存按钮 → `保存中…` + disabled（复用 `settings.saving` 文案风格） |
| 后端不可达 | 顶部错误条 + `重试` 按钮；**保留用户输入** |
| 名称非法实时反馈 | 输入 `Fraction Quiz` → 自动转为 `fraction-quiz`，并提示"已自动转为合法格式" |

---

## 4. UI 设计

### 4.1 方案取舍（**这是需要你拍板的 D2**）

| 方案 | 形态 | 优点 | 缺点 |
|---|---|---|---|
| **A 面板内切换** | 复用 `ViewState`，列表与编辑器都在 380px 面板内 | 与现有 LLM 配置流程完全一致；零新容器；移动端天然全屏 | **编辑器正文宽仅 ~348px**，Markdown 指令（可能几十上百行）极难读；无 `<textarea>` 先例可参照 |
| **B 面板列表 + 宽 Modal 编辑器**（推荐） | 列表在面板内；点编辑/新建 → 打开 `width: isMobile ? "100%" : 600` + `zIndex 200` 的 Modal（照抄 `PrivacyPolicy` 容器） | 编辑器宽度 600（移动端全屏），与 `PrivacyPolicy`/`ImportModal` 同族；列表仍与设置面板一致 | 多一层容器；需处理"Modal 开着时关面板"的层级关系 |
| C 全部放 Modal | 面板里只放一个「管理 Skill」按钮，列表与编辑器都在 600px Modal | 空间最充裕 | 与设置面板的其他区块（都是就地展开）风格割裂；多两次点击 |

**推荐 B**。理由：列表仍保持"设置在面板内就地展开"的一致性，而编辑器获得 600px 宽度（≈1.7 倍），
且有 `PrivacyPolicy` 的 600px + zIndex 200 现成先例可抄——不是新发明。

### 4.2 推荐方案的 wireframe（桌面）

**① 设置面板内的 Skill 区（380px）**

```
┌─ 设置 ────────────────────────────── [📌] [×] ┐
│ 界面语言                                        │
│ [中文] [繁中] [English]                         │
│                                                 │
│ LLM 配置                                        │
│ ...                                             │
│                                                 │
│ ─────────────────────────────────────────────── │
│ Skill                        [＋ 新建 Skill]    │  ← 新区块，与「内容生成设置」同级
│                                                 │
│ ┌─────────────────────────────────────────────┐ │
│ │ batch                            [内置] [⋯] │ │
│ │ 一次批量生成多个页面（3 个以上，或用户明确…  │ │
│ │ 生效中                                       │ │
│ ├─────────────────────────────────────────────┤ │
│ │ learning                         [内置] [⋯] │ │
│ │ 系统学习一个主题：先摸底再规划，按计划逐步…  │ │
│ │ 生效中                                       │ │
│ ├─────────────────────────────────────────────┤ │
│ │ recap                            [内置] [⋯] │ │
│ │ 总结回顾：把学过的内容串成一条线…            │ │
│ │ 生效中                                       │ │
│ ├─────────────────────────────────────────────┤ │
│ │ 分数练习生成                      [我的] [⋯] │ │
│ │ 用户说"出三套分数练习"时用，逐题带解析        │ │
│ │ 生效中 · 改动下一轮对话生效                  │ │
│ ├─────────────────────────────────────────────┤ │
│ │ batch                            [我的] ⚠️   │ │
│ │ （内置 Skill 占用此名字，你的文件被忽略）     │ │
│ └─────────────────────────────────────────────┘ │
│                                                 │
│ 法律与隐私                                      │
│ ...                                             │
└─────────────────────────────────────────────────┘

行内 [⋯] 菜单（我的）：[编辑] [删除]
行内 [⋯] 菜单（内置）：[查看] [复制为我的]
```

**② 编辑器 Modal（600px，桌面）**

```
        ┌─ 新建 Skill ──────────────────────────────── [×] ┐
        │                                                   │
        │  名称                                              │
        │  ┌─────────────────────────────────────────────┐  │
        │  │ fraction-quiz                               │  │
        │  └─────────────────────────────────────────────┘  │
        │  小写字母与连字符，如 fraction-quiz。这是模型识别     │
        │  该 Skill 的标识，保存后不可改名。                  │
        │                                                   │
        │  何时使用（description）             12 / 200      │
        │  ┌─────────────────────────────────────────────┐  │
        │  │ 用户要针对某个知识点出练习题时用。            │  │
        │  └─────────────────────────────────────────────┘  │
        │  ⚠️ 模型只凭这一句话决定"什么时候用这个 Skill"。     │
        │     写得具体，别写成通用描述。                      │
        │                                                   │
        │  指令正文（instructions）              38 行        │
        │  ┌─────────────────────────────────────────────┐  │
        │  │ ## 何时用                                    │  │
        │  │ 用户要求出题、练习、测验时…                   │  │
        │  │                                             │  │  ← textarea，等宽字体
        │  │ ## 怎么做                                    │  │     resize: vertical
        │  │ 1. 先用 get_node 读节点…                     │  │     minHeight ~40vh
        │  │                                             │  │
        │  └─────────────────────────────────────────────┘  │
        │  这段文字会在该 Skill 被激活时交给模型。             │
        │  改动在你下一句话时生效。                           │
        │                                                   │
        │  ┌───────────────┐                                │
        │  │ 预览将注入的内容 │  ← 可选折叠区，见 §9 D7        │
        │  └───────────────┘                                │
        │                                                   │
        │                            [取消]  [保存]         │
        └───────────────────────────────────────────────────┘
```

**③ 移动端（`isMobile`）**

面板与编辑器**都是全屏**（面板 `width: 100%`；编辑器 Modal `width: 100%`）。
移动端反而更宽（= 屏宽），所以 §4.1 的"380px 太窄"在移动端不存在。
需注意：移动端键盘弹起时 `minHeight: 40vh` 的 textarea 会被顶；改为 `flex: 1` 自适应 + 底部固定按钮条。

### 4.3 组件拆分

| 文件 | 职责 | 预计行数 |
|---|---|---|
| `SettingsPanel/SkillsSection.tsx` | 面板内的区块：列表 + 空态 + 「新建」按钮 + 行内 `⋯` 菜单 | ~180 |
| `SettingsPanel/SkillEditorModal.tsx` | 编辑器 Modal：三字段 + 校验 + 保存/取消 + 未保存确认 | ~260 |
| `SettingsPanel/skills-helpers.ts` | 纯函数：name 规范化（`toKebabCase`）、字段校验、长度计数、（可选）预览渲染 | ~90 |
| `SettingsPanel/SkillsSection.test.tsx` | 组件测（见 §7） | — |
| `SettingsPanel/SkillEditorModal.test.tsx` | 组件测 | — |
| `services/api/skills.ts` | `apiListSkills` / `apiReadSkill` / `apiSaveSkill` / `apiDeleteSkill`（走 transport，`_url` 约定） | ~80 |
| `i18n/{zh-CN,zh-TW,en-US}.json` | `settings.skills.*` 命名空间（三份） | — |
| `SettingsPanel.tsx`（改） | 挂载 `<SkillsSection>`；新增 `ViewState` 不需要（用 Modal，方案 B） | +3 行 |

**为什么不把三个文件塞进 `SettingsPanel.tsx`**：该文件已 **1644 行**，项目规范要求"一文件一职责、尽量 <300 行"。

### 4.4 交互细节清单

| 细节 | 决定 |
|---|---|
| name 输入 | 实时 `toLowerCase()` + 非法字符替换为 `-`，并给"已自动转换"提示；不允许空格 |
| textarea | 等宽字体（`ui-monospace, Menlo, Consolas, monospace`）、`resize: vertical`、Tab 插入两空格（不跳焦点） |
| 保存快捷键 | 桌面 `Ctrl/Cmd + S` 保存；移动端无 |
| 未保存离开 | 点 × / 点遮罩 / Esc → 若有改动弹二次确认 |
| 焦点管理 | Modal 打开聚焦 name 字段；关闭后焦点回到触发的行按钮 |
| 无障碍 | Modal `role="dialog"` + `aria-modal` + `aria-labelledby`；行内 `⋯` 按钮有 `aria-label` |
| 错误提示位置 | 字段级错误在字段下方；请求级错误在 Modal 顶部（红色条 + 重试） |
| toast | 复用现有内联消息范式（`SettingsPanel.tsx:72` `saveMsgType` + 自动消失） |

### 4.5 视觉规格（对齐现有硬编码值）

| 元素 | 规格 | 依据 |
|---|---|---|
| 区块标题 | `fontSize: 14, fontWeight: 600, color: "#333"` | `SettingsPanel.tsx:1292` |
| 行容器 | `border: "1px solid #e0e0e0", borderRadius: 6, padding: "10px 12px"` | `:692` 系列 |
| 主按钮（保存/新建） | `background: "#4a90d9", color: "#fff", borderRadius: 4, padding: "6px 12px", fontSize: 13` | 与现有主按钮一致（执行时对照 `:1369` 邻近代码） |
| 次按钮（取消/返回） | `background: "#f0f0f0", borderRadius: 4, padding: "4px 10px", fontSize: 13` | `:726-733` |
| 徽章 | `fontSize: 11, padding: "1px 6px", borderRadius: 3` | `DebugPage.tsx:450` 同族 |
| 提示文字 | `fontSize: 12, color: "#999"` | `:761` |
| 危险色（删除/警告） | `#d9534f`（执行时对照现有 delete 按钮取色） | `:1596-1620` |

---

## 5. 前端状态与数据流

```
SettingsPanel（380px 面板）
  └─ SkillsSection
       │  mount / 保存成功后 → apiListSkills(userId)
       │     └─► transport.request("skills:list", { _url: `/api/skills/${userId}` })
       │            └─► 后端返回 { skills: [{name, description, source, effective, skippedReason?}] }
       │
       ├─ state: skills[] | loading | error
       ├─ state: menuOpenFor（行内 ⋯ 展开的 name）
       ├─ state: deleteTarget（行内二次确认，复用 SettingsPanel 范式）
       └─ state: editorOpen + editorInitial（null=新建 / Skill=编辑或复制）
              │
              ▼
          SkillEditorModal（600px）
              ├─ 本地 draft state（name/description/instructions）
              ├─ dirty 计算（与 initial 深比较）
              ├─ 保存 → apiSaveSkill → 成功则 onSaved() 回列表刷新 + toast
              └─ 取消/关闭 → dirty 则二次确认
```

**关键点**：
- **列表数据里带 `effective` 与 `skippedReason`**，前端才能渲染 §3.2 流程 E 的"未生效"行——
  这两个字段来自后端读 `registerFromDirectories` 的 `skipped`/`superseded`，**后端已有数据，只是没暴露**。
- **草稿永不因请求失败而丢**（保留在 Modal 的 draft state 里）。
- 不引入全局状态库（现有组件都用局部 `useState`）。

---

## 6. i18n 文案清单（新增 `settings.skills.*`，三语言都要加）

| key | zh-CN 建议文案 | 用途 |
|---|---|---|
| `settings.skills.title` | `Skill` | 区块标题 |
| `settings.skills.new` | `新建 Skill` | 按钮 |
| `settings.skills.sourceBuiltin` | `内置` | 徽章 |
| `settings.skills.sourceMine` | `我的` | 徽章 |
| `settings.skills.effective` | `生效中` | 状态 |
| `settings.skills.takesEffectNextTurn` | `改动下一轮对话生效` | 状态后缀 |
| `settings.skills.shadowedByBuiltin` | `（内置 Skill 占用此名字，你的文件被忽略）` | 未生效说明 |
| `settings.skills.empty` | `你还没有自己的 Skill。可以「新建」，或在上面任一内置 Skill 上选「复制为我的」改一份。` | 空态 |
| `settings.skills.actionEdit` | `编辑` | 菜单 |
| `settings.skills.actionDelete` | `删除` | 菜单 |
| `settings.skills.actionView` | `查看` | 菜单 |
| `settings.skills.actionDuplicate` | `复制为我的` | 菜单 |
| `settings.skills.nameLabel` | `名称` | 表单 |
| `settings.skills.nameHint` | `小写字母与连字符，如 fraction-quiz。这是模型识别该 Skill 的标识，保存后不可改名。` | 表单 |
| `settings.skills.nameAutoFixed` | `已自动转为合法格式` | 实时反馈 |
| `settings.skills.nameReserved` | `"{{name}}" 是系统保留名，请换一个` | 保留设备名拦截 |
| `settings.skills.descLabel` | `何时使用` | 表单 |
| `settings.skills.descHint` | `模型只凭这一句话决定"什么时候用这个 Skill"。写得具体，别写成通用描述。` | 表单（**最关键的一行提示**） |
| `settings.skills.instructionsLabel` | `指令正文` | 表单 |
| `settings.skills.instructionsHint` | `这段文字会在该 Skill 被激活时交给模型。改动在你下一句话时生效。` | 表单 |
| `settings.skills.saveSuccess` | `已保存，下一轮对话生效` | toast |
| `settings.skills.deleteConfirm` | `确定删除 Skill "{{name}}"？模型将不再按它行事。此操作不可恢复。` | 确认 |
| `settings.skills.overwriteConfirm` | `已存在同名 Skill "{{name}}"，保存将覆盖它。` | 确认 |
| `settings.skills.conflictBuiltin` | `该名字是内置 Skill，无法占用。请改名，或用内置行上的「复制为我的」。` | 409 |
| `settings.skills.discardChanges` | `放弃未保存的修改？` | 确认 |
| `settings.skills.nameRequired` / `descRequired` / `instructionsRequired` | `请填写名称` / `请填写何时使用` / `请填写指令正文` | 字段级 |

---

## 7. 测试用例（组件级，vitest）

| 编号 | 场景 | 期望 |
|---|---|---|
| TC-UI-M10-1 | 列表渲染内置 + 我的 + 未生效行 | 三态徽章正确；未生效行显示 shadowed 文案 |
| TC-UI-M10-2 | 空态 | 显示空态文案 + 「新建」可用 |
| TC-UI-M10-3 | 点内置行 `⋯` | 菜单只有「查看」「复制为我的」（**无编辑/删除**） |
| TC-UI-M10-4 | 点我的行 `⋯` | 菜单有「编辑」「删除」 |
| TC-UI-M10-5 | 复制为我的 | 编辑器预填原内容；name = `原名-copy`；已存在同名则 `-copy-2` |
| TC-UI-M10-6 | name 输入 `Fraction Quiz` | 变为 `fraction-quiz` + 提示自动转换 |
| TC-UI-M10-7 | 三字段有任一为空时点保存 | 保存按钮 disabled，或字段级报错，**不发请求** |
| TC-UI-M10-8 | 保存 409（与内置同名） | 顶部显示 `conflictBuiltin` 文案；**draft 保留** |
| TC-UI-M10-9 | 保存成功 | 列表刷新 + toast `已保存，下一轮对话生效` |
| TC-UI-M10-10 | 有改动时点 × | 弹二次确认；取消则 Modal 仍开着且内容不变 |
| TC-UI-M10-11 | 删除二次确认 → 确认 | 调 DELETE；行消失；toast |
| TC-UI-M10-12 | 请求失败（网络） | 顶部错误条 + 重试；**draft 不丢** |
| TC-UI-M10-13 | 移动端（`isMobile=true`） | 面板与 Modal 均全屏；底部按钮条固定 |
| TC-UI-M10-14 | Tab 键在 textarea 内 | 插入两空格，焦点不跳走 |
| TC-UI-M10-15 | 无障碍 | Modal 有 `role="dialog"` + `aria-modal`；行内按钮有 `aria-label` |
| TC-UI-M10-16 | name 输入 `con` / `nul` / `aux` | 前端预校验拦住，显示保留名文案，**不发请求** |
| TC-UI-M10-17 | 「未生效」行的判定 | 构造 `skipped` 含 `protected builtin skill` 但 `superseded` **为空**的响应 ⇒ 仍必须渲染为「未生效」（**防只读 `superseded` 的回归**） |

---

## 8. 实施 T 项（依赖顺序）

| T | 内容 | 依赖 |
|---|---|---|
| T1 | `services/api/skills.ts` + transport 接线 | 后端路由就绪 |
| T2 | i18n 三语言 `settings.skills.*` | — |
| T3 | `skills-helpers.ts` + 单测（name 规范化、校验） | — |
| T4 | `SkillsSection.tsx` + 列表/空态/徽章/未生效行 | T1 T2 T3 |
| T5 | 行内 `⋯` 菜单 + 删除二次确认 | T4 |
| T6 | `SkillEditorModal.tsx`（三字段 + 校验 + 保存） | T1 T2 T3 |
| T7 | 复制为我的（预填 + name 去重后缀） | T4 T6 |
| T8 | 未保存离开确认 + 焦点/键盘/无障碍 | T6 |
| T9 | 挂载进 `SettingsPanel.tsx` + 移动端验证 | T4 T6 |
| T10 | 组件测试 TC-UI-M10-1..15 | T4 T6 T7 T8 |
| T11 | 桌面 + 移动双端手工验证（截图归档 `plan/tmp/`） | T9 T10 |

---

## 9. 需要你拍板的决策点（评审重点）

> ✅ **审批记录（2026-09-17）：D1–D9 全部按本文建议批准。**
> D1=①维持内置保护；D2=B（面板列表+600px Modal）；D3=提供「复制为我的」；D4=只显示 name；
> D5=改名只读；D6=不展示项目级；D7=v1 不做预览；D8=不做试运行；D9=description 200 / instructions 8000。
> 执行人按此开工，不必再确认。
>
> ⚠️ **2026-09-18 变更：D3 作废** —— 内置 Skill 不再展示，「复制为我的」入口移除（见文首「变更记录」）。
> ⚠️ **2026-09-18 变更：D4 部分作废、D5 作废** —— 名称字段不再只显示 kebab 的 `name`：
> 新增展示名 `title`（用户任意输入，可中文），Skill ID 由系统生成；**改名改为直接改展示名**
> （不再"删 + 建"）。见文首「变更记录」第 4 条。

| # | 决策 | 选项 | 我的建议 |
|---|---|---|---|
| **D1** | **内置 Skill 能不能被用户覆盖？**（§1.7 —— 这条决定"改措辞"这个诉求能否实现） | ① 维持内置保护，用户只能新建**不同名**的私有 Skill（内置行提供「复制为我的」作为替代路径）<br>② 放开保护：用户同名可覆盖内置 | **①**。②要动 `file-source.ts:183-189` 的安全红线，且会让**选路基线随用户数据漂移**（`2. 现状.md` 明确把内置措辞当作基线）。但请确认：**你接受"内置 Skill 的措辞只能由开发者改（改 TS 并发版）"吗？** 若不接受，这就是"大动作阶段"必须先解决的前置问题 |
| **D2** | 编辑器放哪 | A 面板内 348px / **B 面板列表 + 600px Modal** / C 全 Modal | **B**（§4.1） |
| **D3** | 是否提供「复制为我的」 | 提供 / 不提供 | ~~**提供**。没有它，"想改内置"的用户完全无路可走~~ → **2026-09-18 作废**：内置 Skill 不再展示，入口移除 |
| **D4** | 名字是否给"人类可读标题" | 只显示 `name` / 增加独立 `title` 字段 | **只显示 name**。name 是模型选路标识，多一个字段会让用户以为改 title 就能改行为 |
| **D5** | 编辑时能否改名 | 只读（改名=删+建） / 可改（后端做重命名） | **只读**。降复杂度；v1 改名走删除+新建 |
| **D6** | 「我的」列表是否展示项目级 Skill（`project-file`） | 不展示 / 只读展示 | **不展示**。终端用户无法操作它，展示只会困惑。开发者在 Debug 页看 |
| **D7** | 是否提供"预览将注入的内容" | 提供（展示 run1 manifest 行 + runN `### name` 块）/ 不提供 | **v1 不提供**，但把 `description` 的提示文案写足（§6 的 `descHint`）。预览是"高级用户"需求，可后续加 |
| **D8** | 是否提供"试运行"（输入一句话，看会不会激活这个 Skill） | 提供 / 不提供 | **不做**。它需要真实 LLM 调用与选路评估，属于另一个量级的工作（可作为独立 backlog） |
| **D9** | 长度上限具体值 | description 200 字符 / instructions 8000 字符（建议） | 需你确认数值。参考：内置 batch description ≈ 180 字符、instructions ≈ 4600 字符（`packages/backend/skills/batch/SKILL.md` 4628 字节） |

---

## 附：关键文件锚点速查

**面板与容器**

- 设置面板容器与视图切换：`packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx:40-46`（`ViewState`）、`:657-706`（容器/宽度/位移）、`:708-756`（Header）、`:758-762`（Body）
- 内联二次确认范式：`SettingsPanel.tsx:104`（`deleteTarget`）、`:350-357`（处理）、`:1596-1620`（渲染）
- 主/次按钮样式：`SettingsPanel.tsx:726-733`、`:1292`、`:1369`
- 宽 Modal 先例：`packages/frontend/src/components/PrivacyPolicy/PrivacyPolicy.tsx:43-59`（600px + zIndex 200/201）
- 多步 Modal 先例：`packages/frontend/src/components/ImportModal/ImportModal.tsx:24`（`Step` 状态机）、`:125`（520px）
- 挂载点（两端共用）：`packages/frontend/src/components/Layout/SharedOverlays.tsx:220`
- 移动端判断：`packages/frontend/src/contexts/DeviceContext.tsx`（`useIsMobile`）

**i18n**

- `packages/frontend/src/i18n/zh-CN.json` / `zh-TW.json` / `en-US.json`
- 可复用键：`common.*`、`settings.edit/delete/saveSuccess/saveFailed/deleteConfirm`

**后端契约（数据来源）**

- Skill 裁决与 `skipped`/`superseded`：`packages/backend/src/agents/skills/file-source.ts:108-223`（`:183-189` 内置保护、`:210-214` 返回结构）
- 内置 Skill 注册（**先于文件源**）：`packages/backend/src/agents/agent-flow.ts:546-556` → `:562-597`（文件源）
- 保存前校验函数：`packages/backend/src/agents/skills/file-source.ts:260`（`parseSkillMarkdown`）
- 三个内置 Skill 的真实内容与体量：`packages/backend/skills/{batch,learning,recap}/SKILL.md`（4628 / 7286 / 1290 字节）
