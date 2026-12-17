# bug：`update_node` 隐式新建页面，导致节点「绑定页面」静默漂移

> **状态**：根因已定位并复现，**未修复**（2026-09-19 排查）
> **线上现场**：`http://180.76.60.240:5173/`，节点 `general-learn-decompose`（第七章 复杂问题拆成简单问题）
> **触发场景**：Agent 对「页面文件名不是 `{nodeId}.html`」的既有节点做「整章重写」
> **影响面**：线上 373 节点中 **43 个**处于同一风险面（详见 §5）
> **同根第二个入口**：`merge_nodes` 的"合并"是**结构级**而非内容级，会把多个源页原样堆叠成一个多页节点（见 **§13**，工作项 §12.12）
> **本文件不修改任何代码**，只做事实归档 + 修复设计，供后续单独排期。
>
> **线上数据的一次实际修复已执行并归档**：2026-09-19 删除 `general-learn-decompose` 的孤儿页 `learn-decompose.html`
> （快照 tag `pre-fix-orphan-learn-decompose-20260919`、数据仓库提交 `d043615`），操作与回滚方式见 §12.8 / §8。
>
> **实施状态（2026-09-19 本次落地）**：§12 的**阶段 0–6 + 阶段 8（M1/M2/M3/M4）全部已实现并带测试**；
> 判定式按用户拍板改成**全量 `bindingChanges`**（修正了本文档早期"只有写规范名才危险"的漏判），
> 并新增显式出入口 `switch_display_page`（update_node）/ `keep_pages`（merge_nodes）；
> **M3 拆工具**已落地（`merge_nodes` 收窄为纯结构 + 新增 `combine_pages`，BASE 工具集 20 → 21）。
> **阶段 7 只做了只读判定**（6 个节点的处置建议见 §12.8 与遗留文档，删除待用户确认）；
> **M3 拆工具**与 **§13.7 路线 A/B** 仍需拍板。遗留项见
> [`../tmp/todo/2026-09-19-binding-drift-leftovers.md`](../tmp/todo/2026-09-19-binding-drift-leftovers.md)。
> ⚠️ **一个必须知情的后果**：新增参数 `switch_display_page` / `keep_pages` 改了工具 `inputSchema`，
> 而 `computePromptHash`（`recording-model.ts:207-219`）把 schema 计入 hash ⇒ **65 份录制判失效**
> （`only-cached` 会 skip、`mixed-cache-test` 会打真机）。按用户要求本次**不做**全量录制，已记为遗留项 §1。

---

## 0. TL;DR

1. 数据模型里**没有「节点↔页面绑定」这个字段**。`node.json` 只有 `html_files: string[]`；
   「用户看到哪个页面」是**读时派生**的：`{nodeId}.html` 优先，否则**磁盘文件名字母序第一个**（`findPrimaryHtmlFile`）。
2. Agent 的 `update_node` 在**没传 `html_filename`** 时，按默认规则写到 `{nodeId}.html`（`normalizeHtmlFileName` 回落 nodeId），
   并且 `addHtmlFile()` **从不删除旧文件**。
3. 于是：**旧页面名 ≠ `{nodeId}.html`** 的节点（导入数据常见）被整章重写一次，就会：
   - 多出一个 `{nodeId}.html` 新文件（旧文件变孤儿）；
   - 因为新文件名**恰好命中派生规则的最高优先级** → **用户看到的页面被静默换掉**。
4. 「导入的任意文件名显示也正常」与「我们预期是 `{nodeId}.html`」并不矛盾：
   前者靠派生规则的**兜底分支**（单文件时命中唯一那个文件），后者只是**多文件冲突时的优先级约定**。
   任何一侧单独存在都没事，**两者同时出现才出事**。
5. 修复建议：**工具默认值改为「复用当前主文件」**（消灭隐式新建）＋ **在 guard 层加程序化检查**（拦住"写入规范名会抢走绑定"的显式路径）＋ 回执显式告知 + 提示词补齐。见 §6。
6. **多文件在当前产品里没有任何消费者**（审计见 §2.8）：前端非测试代码读 `html_files` **0 命中**，TabBar/PageViewer/地图/节点搜索全用单数 `html_file`；旧的多页显示模型（`pages: PageRef[]` 嵌入结构）已在 `a1892cd`「页面型节点合并HTML」/`5e5fcac`「全面对齐 V2 Page=Node」中彻底移除。`html_files` 数组如今只剩一条真实价值：**不删旧文件，避免已分享 URL 变 404**（外加导入/合并的结构产物）。
7. 因此**不建议改回单文件 schema**，而应：写入默认复用当前主文件（§6.1）＋ guard/数据层不变量禁止隐式漂移（§6.2/§11）＋ 可选把"保留旧文件"改为**归档**（移入 `archive/` + 路由 fallback，§2.8-C）。
   注意一个关键细节：**展示主文件来自磁盘列举、不是 `html_files` 字段**，所以"从数组里删掉"并不能让它从展示中消失。
8. **写 `html_files` 的生产路径共 9 处，其中 4 处完全不经过 LLM**（ZIP 导入、单页导入路由、摸底卷自动建页、合并时按磁盘重算）——所以只给 `update_node` 加 guard 覆盖不全，清单与落点见 §10 / §11。
9. **同根的第二个入口：`merge_nodes` 的"合并"是结构级、不是内容级**（§13）。用户说"合并"想要"把两页内容合成一页"，工具实际做的是**节点合并 + 源页原样堆叠**（`html` 参数可选，线上两次调用都没传），于是合并节点留下 N 个页面、UI 只显示一个 → 看起来就是内容丢了。工作项见 §12.12。

---

## 1. 现象（用户视角）

用户在聊天框里反复说「我看不到你修改」，最后一次要求「把这个节点的绑定修改一下，绑定到你修改的 HTML 页面上」。
排查发现该节点目录下**同时存在两个 HTML 文件**，且聊天 Agent 给出的「节点有两个页面」说法
**在文件层面属实**（这也不是模型幻觉）。

---

## 2. 数据模型事实：节点 ↔ 页面「绑定」到底是怎么来的

### 2.1 没有绑定字段

`KnowledgeNodeSchema`（`packages/shared/src/schemas/map.ts:117-132`，当前 `_version: 13`）字段为：

```
id / label / parent / children / level / grade / tags / status / relations / node_type / html_files / guidance / _version
```

其中 `html_files: z.array(z.string())`（V1/V6/V7 都是数组，`map.ts:96/112/128`）。
**没有任何 `primary_html_file` / `page_ref` / `binding` 字段。**

### 2.2 「显示哪个页面」是读时派生的

```ts
// packages/backend/src/services/map/html-files.ts:31-38
export async function findPrimaryHtmlFile(nodeDir, nodeId, htmlFilesList?) {
  const files = htmlFilesList ?? await findHtmlFiles(nodeDir);
  if (files.length === 0) return null;
  const defaultName = `${nodeId}.html`;
  if (files.includes(defaultName)) return defaultName;   // ① 规范名优先
  return files[0];                                        // ② 否则字母序第一个
}
```

- `findHtmlFiles()`（`html-files.ts:20-27`）读**磁盘目录**并 `.sort()` —— 字母序。
- `readFullMap()`（`packages/backend/src/services/map-service.ts:306-311`）在运行时覆盖节点字段：
  `html_files` 用**磁盘排序结果**、`html_file`（单数）用 `findPrimaryHtmlFile()`。前端地图/Tab 用的就是这个 `html_file`。

### 2.3 为什么「导入的任意文件名」显示也正常

因为派生规则的**兜底分支**命中它：节点目录里只有那一个 HTML 文件时，`files[0]` 就是它，`{nodeId}.html` 根本不需要存在。

本次线上节点就是这种：它只有 `learn-decompose.html`（来自地图 ZIP 导入），显示一直正常。

### 2.4 那「预期是 `{nodeId}.html`」是怎么来的？——写侧与读侧的隐式咬合

| 侧 | 规则 | 位置 |
|---|---|---|
| 写侧 | 工具写页面时，`html_filename` 缺省 → 回落 `${nodeId}.html` | `packages/backend/src/agents/tools/map-tools.ts:633`、`packages/backend/src/agents/path-guard.ts:153-171`（`finalBase = sanitized || nodeId`） |
| 读侧 | 多文件时 `${nodeId}.html` 拥有最高优先级 | `html-files.ts:36-37` |

**正反馈**：agent 生成的页面天然叫 `{nodeId}.html` → 它一旦存在就自动成为主页面 → 大家就以为"主页面就该叫这个名"。

但这是个**纯粹的隐式约定**：

- schema 没写；
- 文档只记录了"一个节点可以有多个 HTML 文件"（`docs/数据schema设计/数据模型与Schema.md:640`：
  「HTML 文件：~~一个节点最多一个 HTML~~ → 多个 HTML 文件，`html_files` 持久化列表」；`:262` 还给了两文件示例）；
- 系统提示词没写；
- `update_node` 的 `html_filename` 描述只说「HTML文件名（语义化）…系统会自动添加」（`tools-schemas.ts:264`），**没有一句"更新已有页面要沿用原文件名"**。

### 2.5 非规范文件名的来源（合法数据，不是脏数据）

| 来源 | 文件名 | 位置 |
|---|---|---|
| 地图 ZIP / 分享导入 | **保留包内原名**（本次的 `learn-decompose.html` 即此来源，`post-import: 如何学习`） | `packages/backend/src/services/share-service.ts:327-334` |
| 节点克隆 / 移动 / 合并 | 保留原文件名 | `map-service.ts:534 / 696`、`map-tools.ts:785-800` |
| 单页手工导入 | 服务端主动派生 `${nodeId}.html`（这条是规范的） | `packages/backend/src/routes/page-import-routes.ts:12,67` |
| Agent 工具生成（无显式名） | `${nodeId}.html` | `path-guard.ts:169-170` |

### 2.6 派生规则的隐患

1. **兜底是"字母序第一"**，不是"node.json 里记录的顺序"。`node.json` 的 `html_files` 是**写入顺序**
   （`docs/数据schema设计/数据模型与Schema.md:199`），但 `readFullMap` 用磁盘排序覆盖它 → 顺序信息在运行时丢失。
   实测：线上 `analogy-thinking` 有 `analogical-reasoning.html` + `transfer-thinking.html`，主页面是字母序靠前的那个 —— 纯属巧合而非意图。
2. 各处（地图 API、`get_node`、`search_html`、`edit_html`、前端 `KnowledgeMap`、内容搜索）**都依赖同一个派生规则**，
   所以规则本身一致；但它**没有任何显式记录**，改一处不会有人知道另一处也要改。
3. 冲突一旦发生，表现出来的是**静默切换**：没有日志、没有回执、没有用户确认（本 bug 的核心）。

### 2.7 「一个节点多个 HTML」是旧设计还是新设计？（结论：**是新设计**，不要往回收）

容易误判，先把方向摆正：

- `docs/数据schema设计/数据模型与Schema.md:640` 的演进对比表写的是
  **「HTML 文件：~~一个节点最多一个 HTML~~ → 多个 HTML 文件，`html_files` 持久化列表」** —— 即
  **"一节点一文件"是旧的，"一节点多文件"是当前设计**；`:262` 还直接给了双文件示例。
- 多文件确实**被现网数据依赖**：ZIP 导入保留原名（`share-service.ts:327`）、合并节点会归并各源页、
  未来"给节点加练习页/动画页"也依赖它（`test-cases/36-multi-html-preserve` 就是为此立的）。
- 真正错配的不是"schema 太旧"，而是**「数据层允许多页」与「UI 只展示一页（单数 `html_file`）」之间没有显式绑定字段**，
  只能靠"命名约定 + 字母序兜底"隐式决定（§2.2）。

**所以不建议把 schema 改回单文件**：代价是 `CURRENT_DATA_VERSION` + migrator + 迁移测试，
还会丢信息（线上已有 6 个多文件节点）并破坏导入/合并语义。
正确方向是**把绑定显式化**（§6.5）**或把"不许隐式漂移"变成硬不变量**（§6.1/§6.2/§11）。

### 2.8 多文件在当前产品里还有消费者吗？（审计结论：**没有任何导航入口**）

**A. 消费面审计**

| 消费面 | 读 `html_files`（复数）？ | 实际行为 |
|---|---|---|
| 前端非测试代码 | ❌ **0 命中** | 只读后端派生的**单数** `html_file` |
| 地图节点 📄 图标 / 右键「打开页面」 | — | `KnowledgeMap.tsx:1021,2089,2118` 用 `d.data.html_file`（单数） |
| TabBar / PageViewer | — | 一个 tab = 一个 URL，**没有文件选择器** |
| 节点搜索（标题） | — | 用 `html_file`（单数） |
| **内容搜索（正文）** | ✅ 后端**按文件**出条目（`content-search-service.ts:139-140`） | ⚠️ 但点结果只 `handleSearchSelect(nodeId)` → **仅高亮节点 + 切回地图，不打开任何页面**（`NodeSearch.tsx:253`、`useLayoutState.ts:137-141`） |
| 历史预览 | — | 取 `htmlFiles[0]`（`history-routes.ts:168`） |
| 聊天里的页面链接 | — | ✅ 能打开**任意具体文件**（`ToolResultCard` → `onOpenPage(link)`，`ChatPanel.tsx:1676-1677`）；但链接滚走就再也找不到 |
| ZIP 导出 / 导入 | ✅ 全量 | 保真 round-trip（`share-service.ts:327-334`） |
| `merge_nodes` | ✅ 全量（按磁盘重算） | 归并源节点页面（`map-tools.ts:786-800`） |

**结论**：多出来的页面**既没有导航入口、也不会被 UI 渲染**（唯一能再次打开它的方式是"聊天里出现过那个 URL"——
这正是用户当时在会话里要求"把链接发出来"的原因）。
更糟的是：内容搜索会**按文件**列出它（可以搜到 A 页），但点击只高亮节点、打开的是**主页面 B** —— 这本身就是个体验 bug。

**B. 旧的多页面显示模型确实已被移除（与用户记忆一致）**

- `packages/` 下 `PageRef` **0 命中**（唯一匹配是 `pageRefreshKey` 的误命中）；
- 移除提交：`a1892cd`「refactor: 工具拆分与数据模型简化 — 单体 update_map 拆为 5 个独立工具，**页面型节点合并HTML**」，
  该提交 diff 中删除了 `export type KnowledgeNode = z.infer<typeof KnowledgeNodeSchema> & Mastery & { pages: PageRef[] }`；
  随后 `5e5fcac`「refactor: 全面对齐 V2 Page=Node 数据模型」；
- 文档自述：`docs/UI功能设计/知识节点HTML页面生成与查看.md:4,16,55`
  「页面就是节点本身，**不存在独立的 `PageRef` 嵌入结构**」；`:360` 直接写「获取节点 `html_files[0]`，新增标签页」；
- "主页面 + iframe 嵌子页"那套（`plan_intro_page` → `generate_viz` → `create_intro_page` → `viz/*.html`）也已废弃：
  页面路由里那条 viz 路由被显式标注 **Legacy** —— `pages.ts:64-66`
  「only used by older nodes generated under the **multi-step architecture**」；
  且 **viz 文件从不进 `html_files`**（`findHtmlFiles` 非递归，只扫顶层 `*.html`）。

**所以 `html_files: string[]` 现在只剩一条真实价值 ——「不删旧文件，避免已分享的 URL 变 404」**
（`test-cases/36-multi-html-preserve` 的用例意图："更新HTML时保留旧文件 → 多HTML文件共存**无死链接**"），
外加导入/合并带来的结构性产物。**"给用户看多个页面"这个语义已经不存在了。**

**C. 一个决定"怎么清理"的关键细节**

展示用的主文件来自**磁盘目录列举**（`findHtmlFiles` 扫 `nodes/{id}/*.html`），**不是来自 `html_files` 字段**（§2.2）。
因此：**把某文件从 `html_files` 数组里删掉，并不能让它停止参与显示优先级与字母序兜底。**
要真正"归档"，必须把它**移出节点目录**（例如 `nodes/{id}/archive/`），并在页面路由加一条 fallback
（顶层找不到 → 去 `archive/` 读），这样老链接仍可访问，而 `html_files` 回归"一节点一页"。

---

## 3. 本次事故完整时间线（证据链）

会话 `s_20260918_232034_036_0002`（LLM：`deepseek-v4.1-flash`），时间已换算为 +0800。

### 3.1 对话上下文（简洁模式）

| # | 角色 | 时间 | 内容（原文摘要） | 工具调用 |
|---|---|---|---|---|
| 9 | 用户 | 09-18 23:44:27 | 「…我希望你把它**写到对应的页面里面，追加到页面里面**作为一个例子。有一个节点是第七章…**你把这一章完整再看一下，我觉得写的不太好**，加上上面的例子，我感觉会生动一点。」 | — |
| 10 | 助手 | 23:45:00 | 「…我按你的思路改…我先规划一下新版结构，再动手写入。规划好了。**现在我把整章重写——理顺骨架、用五**」（文本在此中断，turn 结束） | `get_node(include_html=true)`、`plan_intro_page` → 产出 `viz/_plan.json`（8 个可视化需求） |
| **11** | **用户** | **09-19 00:05:28** | **「继续，」** | — |
| 12 | 助手 | 00:07:34 | 「我继续把这章写好…**由于要重写整章，我直接更新整个页面**。被拦截了…重新提交。搞定啦！」 | `get_node(include_structure=true)` + `update_node` ×2（第 1 次被 Guard 拦，第 2 次成功） |

> 「继续，」不是新指令，是"上一轮只规划没写入"的续跑指令；**真正下达意图的是 #9**。

### 3.2 关键操作与落盘时刻

`traces/agents/s_20260918_232034_036_0002.jsonl`（turn `t_1789747528302_bgbg2s`）：

| UTC | 事件 |
|---|---|
| 16:05:32 | `get_node` |
| 16:06:13 | `guard_check: update_node allowed=false` — 「HTML 内容包含Unicode 数学符号…× → 用 `$\times$`；÷ → 用 `$\div$`」 |
| 16:06:19 | `update_node`（第 1 次） |
| 16:07:01 | `update_node`（第 2 次） |
| 16:07:02 | `tool_call_end`：`已更新「第七章 复杂问题拆成简单问题」：学习页面已更新` |

**原始工具参数**（`llm-raw-logs/s_20260918_232034_036_0002-学习难题拆解：补齐小知识.log` 第 3744–3755 行）：

```
  2. update_node (chatcmpl-tool-981d718c726b107f)
     { "node_id": "general-learn-decompose", "html": "<button class=\"back-btn\" …" }
  3. update_node (chatcmpl-tool-a4b00c49c7ce0de5)
     { "node_id": "general-learn-decompose", "html": "<button class=\"back-btn\" …" }
```

**两次调用都没有 `html_filename`**。全会话所有工具调用的参数键只有：
`node_id / html / include_html / include_structure / query / max_matches / knowledge_desc` —— **从未出现过 `html_filename`**。

工具回执（会话 JSON）给出的落盘链接：
`link: /api/pages/default/general-learn-decompose/general-learn-decompose.html`
—— 即 `normalizeHtmlFileName(undefined, "general-learn-decompose")` = `general-learn-decompose.html`。

### 3.3 文件系统与 git 快照（数据目录 `data/default` 是 git 仓库，每 turn 前后自动 commit）

| 快照 | 时间 | 提交信息 | 该节点目录 HTML | `node.json` 的 `html_files` | 派生 `html_file` |
|---|---|---|---|---|---|
| `543ef42` | 09-18 08:05:46 | post-import: 如何学习 | `learn-decompose.html` | `["learn-decompose.html"]` | learn-decompose.html |
| `e74df1b` | 09-18 14:59:13 | pre-prompt: 7个生词… | 同上 | 同上 | 同上 |
| `1a10214` | 09-18 23:45:10 | post-prompt: 速度的例子… | +`viz/_plan.json` | 同上 | 同上 |
| `ea7f0c3` | **09-19 00:05:28** | **pre-prompt: 继续，** | 同上 | 同上 | 同上 |
| **`0c2dcd8`** | **09-19 00:07:39** | **post-prompt: 继续，** | **+`general-learn-decompose.html`** | **两个** | **general-learn-decompose.html ← 翻转** |
| `6cbbb5d` | 09-19 09:34:10 | pre-prompt: 绑定修改… | 同上 | 同上 | 同上 |

文件系统原始时间：

```
learn-decompose.html          Birth 2026-09-18 08:05:45   mtime 2026-09-18 11:08:21   27742 B
general-learn-decompose.html  Birth 2026-09-19 00:07:02   mtime 2026-09-19 00:07:02   33854 B  ← 新建，含"速度/长方形"
node.json                     Birth 2026-09-18 08:05:45   mtime 2026-09-19 00:07:02    1582 B
viz/_plan.json                Birth 2026-09-18 23:44:55
```

现网 API 实测：`GET /api/map/default` → `html_file: "general-learn-decompose.html"`，
`html_files: ["general-learn-decompose.html","learn-decompose.html"]`（注意：这里是**磁盘字母序**，与 node.json 的追加顺序不同）。

### 3.4 模型当时看得到旧文件名，但没被告知要用它

turn 5 / turn 6 的注入上下文（`context.ts:465-466`，raw log 第 2554 / 3304 行）：

> `**用户选中的节点**：第七章 复杂问题拆成简单问题 (general-learn-decompose)，…，**页面文件：learn-decompose.html**`

turn 7 起变为两个文件。

### 3.5 附带发现（非本 bug，但同一次排查产出）

09:30 / 09:33 / 09:34 三个 turn（用户后来贴出的那段"我读了主文件…搞定！这次真的成功了 ✅"）
**一次工具调用都没有**：trace 里 `has_tools=true`、`finish_reason=stop`、`tool_call_end` 数 = 0，只有 174/156/257 条 `text-delta`；
磁盘文件 mtime 停在 00:07:02，也没有对应的 post-prompt 提交。**那段"成功"是纯文本自述，没有任何写入落地。**
（另有 turn 9「做动图」也是 0 工具调用；`viz/_plan.json` 规划了 8 个可视化，`viz/*.html` 至今一个都不存在。）

---

## 4. 根因（5 层，逐层有证据）

**R1｜任务被定性为「整章重写」。**
用户 #9 的话里既有「追加到页面里面」（编辑意图）也有「这一章完整再看一下…写的不太好」（重写意图）；
模型选了后者并自述：「由于要重写整章，我直接更新整个页面」。

**R2｜"整章重写"只能落到 `update_node(整页 html)`。**
`edit_html` 是 `old_string`→`new_string` 精确替换（`context-prompts.ts:42`），替换 ~460 行正文不现实。
→ **从这一步起，"编辑既有页面"这条路就被绕开了。**

**R3｜`update_node` 未传 `html_filename`，默认名 = `{nodeId}.html`。**
`map-tools.ts:633` → `normalizeHtmlFileName(args.html_filename, args.node_id)`；缺省回落 nodeId（`path-guard.ts:169-170`）。
原始参数证实两次调用都只有 `node_id` + `html`（§3.2）。

**R4｜旧页面名不是 `{nodeId}.html` → 落成第二个文件。**
`addHtmlFile()` 只写新文件 + push 进 `html_files`，**从不删除/重命名旧文件**
（`map-tools.ts:615` 注释 `do NOT delete existing files`，`:671`；`map-service.ts:394-405`）。
旧名 `learn-decompose.html` 来自地图 ZIP 导入（§2.5）。

**R5｜规则缺失 / 反向暗示，两处：**
- 本会话是**简单模式**：raw log 中 `单步生成模式` 出现 24 次，`单文件介绍页生成模式` **0 次**。
  仓库里唯一那条「更新已有介绍页 → 小改用 edit_html / 大幅重写用 update_node」的规则位于
  `SINGLE_FILE_INTRO_PROMPT`（`context-prompts.ts:267-334`，其中 `:328-334`），
  **本会话日志里 `更新已有介绍页`、`大幅重写` 各出现 0 次 —— 从未注入。**
- 反而注入了 `BASE_SYSTEM_PROMPT` 的 `### HTML内容保留规则`（`context-prompts.ts:200-201`，日志 12 次）：
  「每个节点可以有多个HTML文件。更新HTML时，旧的HTML文件不会被删除，保持链接有效。」
  → 这句话把"多出文件"正当化了，模型没有任何理由警觉"这一写会换掉用户看的页面"。

**R6（放大器）｜新文件名恰好命中读侧最高优先级** → 绑定静默漂移（§2.2）。这是"多一个文件"升级为"用户看到的东西变了"的关键。

---

## 5. 影响面（线上实测，2026-09-19 数据 `data/default`）

- 节点总数 373；**含 2 个以上 HTML 文件的节点 6 个**；
- **页面文件名不等于 `{nodeId}.html` 的节点 43 个**（≈11.5%）——这些节点只要被同样方式整章重写一次就会复现本 bug。

6 个双文件节点：

```
analogy-thinking                  -> analogical-reasoning.html, transfer-thinking.html
general-learn-decompose           -> general-learn-decompose.html, learn-decompose.html   ← 本次
general-learn-shortcut            -> general-learn-shortcut.html, learn-shortcut.html
math-cube-nets-threethree-demo    -> math-cube-nets-33-demo.html, math-cube-nets-threethree-demo.html
money-management                  -> financial-literacy.html, financial-management.html
science-stevenson-replace-sun-intro -> stevenson-replace-sun.html, stevenson-replace-sun.html.html
```

> 最后一个 `.html.html` 双后缀是**另一个已知 bug**（文件名派生区域的历史问题）：
> `plan/tmp/2026-07-03-html-filename-double-suffix-bug.md`，修复即 `normalizeHtmlFileName`（`path-guard.ts:130-171`）。
> 说明"文件名派生"这一带反复出问题，本 bug 与它同源（都缺"单一事实来源 + 显式规则"）。

---

## 6. 修复方案

> 本节是**设计依据与备选对比**（含各自权衡）；**已拍板、按顺序执行的实施计划见 §12**。

### 6.1 P0-1（根治，改默认值）：`update_node` 缺省时复用当前主文件

不传 `html_filename` 时，filename 不再回落 `{nodeId}.html`，而是**复用节点当前主文件**（`findPrimaryHtmlFile`）；
节点无页面时才用 `{nodeId}.html`。

- 落点：`packages/backend/src/agents/tools/map-tools.ts:633`（更新节点）、`:804`（合并节点）、`:919`（中间节点）同源问题。
- 语义：与"更新页面"这个动作本身一致 —— 更新就该更新用户正在看的那个页面。
- 想新增第二页时，模型**显式传 `html_filename`** 即可（这是它表达意图的唯一方式，见 6.2）。
- 兼容性：对现有"规范名节点"（绝大多数）行为完全不变。

**建议抽出单一事实来源**（关键工程建议，避免 guard 与工具两条规则漂移）：

```ts
// 建议新文件：packages/backend/src/services/map/html-target.ts（或放进 html-files.ts）
export interface HtmlWriteTarget {
  filename: string;         // 实际要写的文件名
  isNewFile: boolean;       // 磁盘上是否不存在 → 会新增文件
  currentPrimary: string | null;
  bindingChanges: boolean;  // 写入后派生主文件是否改变
}
export async function resolveHtmlWriteTarget(opts: {
  nodeDir: string; nodeId: string; htmlFilename?: string; diskFiles?: string[];
}): Promise<HtmlWriteTarget>;
```

`update_node`（写入前）与 guard（拦截前）**都调它**，保证"实际写哪个文件"与"guard 判断写哪个文件"永远一致。

### 6.2 P0-2（用户特别要求）：在 guard 层加程序化检查 —— 该检查怎么查

**先明确两件事：**

1. **Guard 的契约不能改参数**：`GuardResult = { allowed: boolean; reason?: string }`（`guard.ts:26-29`），
   guard 只能"放行 / 拒绝 + 给理由"。所以：
   - 「自动复用当前主文件」**必须放在工具内**（6.1），guard 做不到；
   - guard 能做的是「拦住会导致绑定漂移的写入，并给出可执行的下一步指令」。
2. **Guard 能读盘**：`GuardContext` 带 `userId` + `dataDir`（`guard.ts:12-24`），
   调用点在 `wrapTool.ts:156-162`，拒绝会以 `操作被策略拦截：<reason>` 回灌给模型（模型可在同 turn 内重试，已被 × ÷ 案例验证）。

**要守的不变量**：

> **I1｜一次写入不得在未明示的情况下改变「用户看到的页面」。**
> **I2｜一个节点可以有多个页面（合法），但新增页面必须是"显式"的。**

**危险判定的精确形式**（**全量判定**，2026-09-19 按用户拍板修正）：

```
危险 ⟺ 写入后的 findPrimaryHtmlFile() !== 写入前的 findPrimaryHtmlFile()
```

即 `resolveHtmlWriteTarget().bindingChanges`（§12.2）。**必须用全量判定，不能用"是否等于规范名"**：
派生规则是「规范名优先，**否则字母序第一**」，所以当节点没有规范名文件时，
**任何排序在现有主文件之前的新名字同样会抢走展示位**——本文档早期版本把这条误判成"绑定不变"
（见下方矩阵第 7 行修正）。现成反例：`tools.test.ts` 的 `fraction-exercise.html` vs
`fraction-intro.html`；`test-cases/36` 原来的 mock 就是这种形态（已按全量判定修正）。
另有一个显式出入口：工具参数 `switch_display_page: true`（2026-09-19 新增，见 §12.4）。

**判定矩阵**（`args.html` 非空时；`effective` = `html_filename` 规范化后的名字，缺省时按 6.1 的规则 = 当前主文件）：

| # | 节点现有页面 | 传了 `html_filename`？ | effective | 新增文件？ | 绑定变化？ | 处置 |
|---|---|---|---|---|---|---|
| 1 | 无 | 否 | `{nodeId}.html` | 是（首页面） | 无 → 新 | ✅ 允许 |
| 2 | 无 | 是 | 任意 | 是（首页面） | 无 → 新 | ✅ 允许 |
| 3 | 有，主文件 = `{nodeId}.html` | 否 | `{nodeId}.html` | 否 | 不变 | ✅ 允许（原地覆盖） |
| 4 | 有，主文件 = `{nodeId}.html` | 是，且已存在 | 已存在文件 | 否 | 不变 | ✅ 允许 |
| 5 | 有，主文件 ≠ `{nodeId}.html` | **否** | 现状默认 `{nodeId}.html` | **是** | **改变** ⚠️ | ⛔ **拒绝**（或 6.1 生效后：复用它 → 允许） |
| 6 | 有，主文件 ≠ `{nodeId}.html` | **是 = `{nodeId}`** | `{nodeId}.html` | 是 | **改变** ⚠️ | ⛔ **拒绝**（要求沿用现有名，或换一个非规范名） |
| 7a | 有，主文件 ≠ `{nodeId}.html` | 是 = 新名字，**字母序在主文件之后** | 新名字 | 是 | 不变 | ✅ 允许 + 回执告知（新增不显示的页面） |
| 7b | 有，主文件 ≠ `{nodeId}.html` | 是 = 新名字，**字母序在主文件之前** | 新名字 | 是 | **改变** ⚠️ | ⛔ **拒绝**（与第 6 行同型；全量判定补上的路径） |
| 8 | 有，主文件 ≠ `{nodeId}.html` | 是 = 已存在的**非主**页面名 | 已存在 | 否 | 不变 | ✅ 允许（编辑那一页） |

> **显式声明出入口**：以上所有"改变绑定"的行，只要调用方**显式传 `switch_display_page: true`**
> （工具参数，2026-09-19 新增）即放行 —— guard 只拦"未声明的静默漂移"，不拦有意的切换。
> 该参数与数据层的 `allowBindingChange`、`merge_nodes` 的 `keep_pages` 是同一套语义。

> **采纳 6.1 之后**：第 5 行不再存在（缺省即复用，永不新增）；guard 只剩第 6 / 7b 两条危险路径，
> 语义变成「**不许把绑定"顺带"从当前页面切到另一个文件**」。想新增一个**会被展示**的页面，
> 请显式传 `switch_display_page: true`；只想留个不展示的页面，取一个字母序在现有主文件之后的名字 —— 天然安全。
> 这也正是"程序化检查"该有的样子：**规则可枚举、无例外、失败信息可执行**。

**伪代码**（`packages/backend/src/agents/guard.ts`，与 `guardUpdateNode` 并列）：

```ts
/** Guard: 禁止未声明地改变"用户看到的页面"（写入 `${nodeId}.html` 或任何会排到最前的新名字）。 */
export async function guardUpdateNodeHtmlBinding(
  args: { node_id: string; html?: string; html_filename?: string; switch_display_page?: boolean },
  ctx: GuardContext,
): Promise<GuardResult> {
  if (!args.html) return { allowed: true };                       // 只改元数据，无风险
  if (args.switch_display_page === true) return { allowed: true }; // 显式声明要切换显示页面
  if (!ctx.dataDir) return { allowed: true };                     // 读不到盘 → fail-open，不误拦

  const nodeDir = path.join(ctx.dataDir, ctx.userId, "nodes", args.node_id);
  const diskFiles = await findHtmlFiles(nodeDir);                  // 纯 fs helper，无循环依赖
  if (diskFiles.length === 0) return { allowed: true };            // 首次写页面

  // 与工具共享同一个推导函数（6.1），避免规则漂移
  const target = await resolveHtmlWriteTarget({ nodeDir, nodeId: args.node_id,
    htmlFilename: args.html_filename, diskFiles });

  if (target.bindingChanges) {   // 全量判定：规范名抢占 + 字母序抢占 都在内
    return { allowed: false, reason:
      `该节点当前的显示页面是 ${target.currentPrimary}，本次写入 ${target.filename} 会让用户看到的页面变成 ${target.nextPrimary}` +
      `（旧页面仍在磁盘上，但不再展示）。请三选一：` +
      `① 传 html_filename="${String(target.currentPrimary).replace(/\.html$/, "")}" 原地更新现有页面（推荐）；` +
      `② 若确实要让新页面成为显示页面，显式传 switch_display_page=true；` +
      `③ 若要新增一个不影响展示的页面，换一个磁盘字母序排在 ${target.currentPrimary} 之后的名字。` };
  }
  return { allowed: true };
}
```

接线：`guard.ts:403-427` 的 `guardUpdateNode` 末尾调用它（放在 Unicode 数学 / 混语检查之后，避免抢错误信息优先级）。
IO 异常一律 **fail-open + `logWarn`**（与项目"guard 不因基础设施问题拦业务"的口径一致）。

> **覆盖范围的边界**：工具层 guard 只覆盖 agent 路径。若要让不变量对**所有**写入生效
> （ZIP 导入、单页导入路由、摸底卷自动建页、合并、以及未来新增的写路径），需要叠加 §11 的数据层不变量。
> 写路径全清单见 §10。

**同类风险点（建议一并评估是否加同一 guard）**：

- `merge_nodes`（`map-tools.ts:785-806`）：先把源节点的页面复制进合并节点目录，再用 `{merged_node_id}.html` 写可选正文 → 同型抢占。
- `add_intermediate_node`（`map-tools.ts:855-919`）：新节点一般无旧页面，风险低。
- `edit_html` / `search_html` / `get_node`：走 `findPrimaryHtmlFile`，**原地读写，无风险**（`html-tools.ts:414-420 / 195 / 89`）。

### 6.3 P0-3（低成本、高收益）：写入回执显式告知

`update_node` 在 `isNewFile === true` 时，回执 display 必须写明：

```
已更新「第七章 复杂问题拆成简单问题」：新增页面 general-learn-decompose.html；
⚠️ 节点显示页面已由 learn-decompose.html 切换为 general-learn-decompose.html
```

理由：本 bug 之所以拖了三轮对话，就是因为**没有任何一处告诉模型/用户"绑定被换了"**。
即使 6.1/6.2 都做了，这条"可观测性"也应该补上（也方便日后排查同类问题）。

### 6.4 P1：提示词补齐

1. 把 `SINGLE_FILE_INTRO_PROMPT` 里的 `### 更新已有介绍页`（`context-prompts.ts:328-334`）
   **提升到 `BASE_SYSTEM_PROMPT`**，让简单模式也有"小改 → `edit_html`；大改 → `update_node`"的规则。
2. 在该节补硬规则：
   > **更新已有页面时必须沿用该页面现有的文件名**（`html_filename` 传现有文件名去掉 `.html` 后缀）。
   > 传与现有文件不同的名字会**新建第二个页面**；若该名字恰好等于节点 ID，还会**切换用户看到的页面**。
   > 只有"确实要新增一个页面"时才传入新名字。
3. `tools-schemas.ts:264` 的 `html_filename` 描述补一句：「更新已有页面时请传该节点当前 HTML 文件名；留空 = 更新当前主页面」。
4. 把 `### HTML内容保留规则`（`:200-201`）补一句风险提示：多文件共存是合法的，但 `{nodeId}.html` 在展示上有最高优先级。

### 6.5 P1（长期，需产品决策）：把"绑定"显式化

三选一（**不建议现在动，属于数据格式变更，需 `CURRENT_DATA_VERSION` + migrator + 升级测试**）：

- **A. 加字段**：`primary_html_file?: string`（schema 变更 + migrator）。
- **B. 约定 `html_files[0]` 即绑定页**：代价小，但必须先修 `readFullMap` 用磁盘排序覆盖 node.json 顺序的问题
  （`map-service.ts:306-311` vs `docs/数据schema设计/数据模型与Schema.md:199` "按写入顺序"）—— 否则顺序不可信。
- **C. 维持派生 + 命名约定，但把规则写进文档/提示词并把优先级降级**：例如取消 `{nodeId}.html` 的读侧特权，
  改为"`html_files[0]` 优先，缺失才字母序"（配合 B 的顺序修复）。

### 6.6 P2：线上存量处理（§5 的 6 个节点）

逐个判断"孤儿页"还是"有意多页"，**不要批量删**（删除不可逆；`git` 历史与"历史回退"都在，但仍是用户数据）：

- 若旧页是孤儿且新页正确（如 `general-learn-decompose`）：可保留（无害），或经用户确认后删除孤儿文件并从 `html_files` 移除。
  ⚠️ 注意：本次用户的诉求是"看到新页面"，而**新页面已经是主页面**（`html_file = general-learn-decompose.html`），
  所以这个节点**不需要任何数据修复**；用户看到旧内容是"打开的 Tab 还钉在旧 URL"（旧 tab 不会自愈，重新从地图打开即可）。
- 若绑定被换错（用户其实要保留旧页）：让目标页面成为主页面 ——
  ① 把目标文件重命名为 `{nodeId}.html`（最稳，直接命中最高优先级）；
  ② 删除占位的规范名文件（危险，需确认）。

### 6.7 修复优先级建议

| 优先级 | 项 | 工作量 | 收益 |
|---|---|---|---|
| P0 | 6.1 缺省复用当前主文件（含 `resolveHtmlWriteTarget` 抽取） | 小 | 根治 |
| P0 | 6.2 guard 检查（判定矩阵第 6 行） | 小 | 兜底 + 显式化 |
| P0 | 6.3 回执告知 | 极小 | 可观测性 |
| P1 | 6.4 提示词补齐 | 极小 | 降低模型误判 |
| P2 | 6.6 存量 6 节点核查 | 中 | 数据整洁 |
| P1 | 6.5 绑定显式化 | 大 | 长期正确性 |

---

## 7. TDD 用例清单（先写失败用例，再改代码）

按项目规范（bug 修复必须 TDD；`BUG:` 前缀标记复现，修好后改断言方向并去掉前缀）：

| # | 用例 | 断言（修复后） | 现状 |
|---|---|---|---|
| 1 | **`BUG:` 非规范名页面 + `update_node{html}` 不传 `html_filename`** | 不新增 `{nodeId}.html`；`html_files` 长度不变；`findPrimaryHtmlFile` 结果不变 | ❌ 失败（会新建 + 抢绑定） |
| 2 | 规范名页面 + `update_node{html}` 不传 `html_filename` | 原地覆盖，文件数不变 | ✅ 已有（`tools.test.ts:600`）需回归 |
| 3 | 显式传**已存在**文件名 + 新正文 | 原地覆盖，不新增 | ✅ 已有（`tools.test.ts:574` 的反向场景） |
| 4 | 显式传**新**名字（非规范名）+ 新正文 | 新增文件、旧文件保留，且**派生主文件不变** | ⚠️ `test-cases/36-multi-html-preserve` 只断言两文件都在，**缺"绑定不变"断言** → 补 |
| 5 | 显式传 `{nodeId}` 而当前主文件 ≠ `{nodeId}.html` | 被 guard 拒绝，reason 含现有文件名与两种改法 | ❌ 需新增 |
| 6 | 节点无页面 + `update_node{html}` | 允许，落到 `{nodeId}.html` | ✅ 需回归 |
| 7 | guard fail-open：`dataDir` 缺失/目录不存在 | 允许（不误拦），且写 `logWarn` | ❌ 需新增 |
| 8 | 端到端（真实 LLM，`src/test-real/`）：非规范名节点 + 用户说"整章重写这个页面" | 最终 `html_files` 未新增文件，且原文件内容被更新 | ❌ 需新增（项目规范要求 agent 行为变更必须真实 LLM 用例） |

---

## 8. 验证步骤

### 本地

```bash
cd packages/backend
npm test                                   # 单测（含新增 guard 用例）
node scripts/test.mjs smoke                # 项目根：快速圈（注意用 v20.19.1）
```

手工复现（造一个非规范名节点的最小环境）：

1. 建目录 `data/{user}/nodes/demo-node/`，放 `demo-custom.html`；
2. `node.json` 的 `html_files: ["demo-custom.html"]`；
3. 让 agent 对该节点 `update_node{html}`（不传 `html_filename`）；
4. 观察：是否新增 `demo-node.html`、`GET /api/map/{user}` 的 `html_file` 是否被切换。

### 线上（现网只读核对，命令已实测可用）

```bash
# 1) 当前绑定与文件列表
curl -s http://180.76.60.240:5173/api/map/default \
  | python3 -c "import sys,json;n=json.load(sys.stdin)['nodes']['general-learn-decompose'];print(n['html_file'], n['html_files'])"

# 2) 绑定翻转的快照边界
ssh root@180.76.60.240 "cd /root/project/knowledge_map/data/default && \
  git log --oneline --name-status -- nodes/general-learn-decompose"

# 3) 翻转前后 node.json 对比
ssh root@180.76.60.240 "cd /root/project/knowledge_map/data/default && \
  git show ea7f0c3:nodes/general-learn-decompose/node.json | grep -o '\"html_files\".*' && \
  git show 0c2dcd8:nodes/general-learn-decompose/node.json | grep -o '\"html_files\".*'"
```

---

## 9. 待决策问题

> **2026-09-19 拍板结果**：① 维持派生 + 命名约定（不做 schema 变更，即不选 §6.5，另立任务）；
> ⑥ guard **两层都做**（工具层 guard + 数据层不变量）；⑨ `merge_nodes` 先做 M1/M2/M4，**M3 待拍板**；
> 其余（②③④⑤⑦⑧⑩）本次未动，逐条状态见下。

1. **绑定要不要变成显式数据字段**（§6.5）？→ **本次不做**（数据格式变更，另立任务）。
2. **"新增页面"是否需要用户确认**（产品层）？→ 未动；现在至少**回执会显式说出**"新增了哪个文件、显示页有没有变"（§12.5）。
3. **多文件且无规范名时，"字母序第一"这个兜底是否可接受**？→ 未动；但全量判定式已把它纳入 guard 保护（§6.2 第 7b 行）。
4. **存量 6 个双文件节点**：哪些是孤儿、哪些是有意多页？→ **已做只读判定**，建议清单见 §12.8 / 遗留文档 §4（删除待用户确认）。
5. `plan/tmp/2026-07-03-html-filename-double-suffix-bug.md` 的残留（`stevenson-replace-sun.html.html`）是否一并清理？→ 未动，列在遗留文档 §4。
6. **guard 落点选哪一层**：→ **两层都做了**：`guardUpdateNodeHtmlBinding`（§12.4）+ `addHtmlFiles` 不变量（§12.7）。
7. **要不要把"保留旧文件"从"平级多页共存"改成"归档"**（§2.8-C）？→ **未做**，列在遗留文档 §6。
8. **内容搜索的"搜到 A 页、打开 B 页"体验 bug**（§2.8-A）要不要一并修？→ 未做，列在遗留文档 §6。
9. **`merge_nodes` 走哪条修法**（§13.6）：→ 选了 ①+②+④（描述/回执 + guard 强制表态 + 三个确定性问题），**③ 拆工具待拍板**（遗留文档 §2）。
10. **已存在的 2 个合并节点走 A 还是 B**（§13.7）：→ **待拍板**（遗留文档 §3）。

---

## 10. 写路径全清单：谁在修改 `node.json` / `html_files`

### 10.1 唯一写入口

`MapService.writeNode()`（`packages/backend/src/services/map-service.ts:240`）是 **`node.json` 的唯一写入口**，
生产代码里所有 `node.json` 变更（含 `html_files`）最终都经过它（全仓库 30+ 处调用）。
`readFullMap()`（`:306-311`）**只读**，它用磁盘列表覆盖 `html_files` 是**内存行为，不写盘** —— 这一点排除了"读取时顺手改写"。

### 10.2 会改动 `html_files` 的生产路径（全量，共 9 处）

| # | 路径 | 位置 | 文件名由谁定 | LLM 参与 | 是否可能改"绑定" |
|---|---|---|---|---|---|
| 1 | `create_node` 工具 | `map-tools.ts:129` | **代码**：`normalizeHtmlFileName(html_filename, node_id)` | 是（可传名） | 新节点，无旧页 → 无 |
| 2 | **`update_node` 工具** | `map-tools.ts:633` + `:671` → `map-service.ts:401`（push） | **代码**：缺省回落 `{nodeId}.html` | ⚠️ 是，但**只传了 `node_id`+`html`** | ✅ **本次事故路径** |
| 3 | `edit_html` 工具 | `html-tools.ts:496` → `addHtmlFile` | 代码：现有主文件（同名） | 是 | push 是 no-op → **不改 `html_files`**（实测：线上 `learn-decompose.html` 的 mtime 未被本会话改过） |
| 4 | `merge_nodes` 工具 | `map-tools.ts:788-800` | **代码**：`mergedNode.html_files = await findHtmlFiles(mergedDir)` ← 全量覆盖 | 是（调工具） | ⚠️ 可能（源页复制进合并目录后按磁盘重算） |
| 5 | `add_intermediate_node` 工具 | `map-tools.ts:913` | 代码：`[]` 起步 | 是 | 新节点 → 无 |
| 6 | **ZIP / 分享导入** | `share-service.ts:327-334` | **代码**：保留包内原文件名 | ❌ **纯代码** | 导入即多文件共存（本节点 `learn-decompose.html` 的来源） |
| 7 | **单页导入路由** | `page-import-routes.ts:67` + `addHtmlFile` | **代码**：强派生 `${nodeId}.html` | ❌ **纯代码** | 限定空节点（`:62-65` 拒绝已有页面）→ 无 |
| 8 | **学习摸底卷自动建页** | `learning-tools.ts:572-587` | **代码**：`normalizeHtmlFileName(undefined, quizNodeId)` | 半（LLM 触发 learning skill，节点与文件名全由代码生成） | 新节点 → 无 |
| 9 | 测试框架 | `test-cases/_runner/run-case.ts:198` | 代码 | — | 仅测试 |

**只读、不写盘的推导路径**（会"看起来像改绑定"但不会落盘）：
`map-service.ts:306-311`（`readFullMap`）、`html-files.ts:34`（`findPrimaryHtmlFile` 默认参数）、
`history-routes.ts:152-170`（历史预览虚拟树，`:168` 用 `htmlFiles[0]`）。

### 10.3 对"是不是代码改的"这个怀疑的回答

**半对，而且方向抓得准：**

- 就本次事故而言：**LLM 触发了写，但"多出一个文件 + 绑定漂移"这两件事 100% 由我们的代码逻辑决定**。
  LLM 只传了 `node_id` + `html`（§3.2 原始参数），它**既没说"新增一个页面"，也没说"叫 general-learn-decompose.html"**：
  文件名是 `normalizeHtmlFileName` 的缺省回落给的，`html_files.push` 是 `addHtmlFile` 做的，
  "这个新名字会抢走绑定"是 `findPrimaryHtmlFile` 的优先级造成的（§2.2）。
  **LLM 既无法预防，也无法从工具回执里感知**（回执只说"学习页面已更新"）。
- 另外确实存在**完全不经过 LLM 的纯代码 `html_files` 写入**：ZIP/分享导入（#6）、单页导入路由（#7）、
  摸底卷自动建页（#8）、合并时按磁盘重算（#4）。
  也就是说：**只要"绑定"是隐式派生的，任何一条写入路径都可能无意中移动它**，不只是 agent 路径。
  这正是 §11 建议把不变量下沉到数据层的理由。

---

## 11. （可选，更根本）把「绑定不变」不变量下沉到数据层

工具层 guard（§6.2）能覆盖 agent 路径，但覆盖不了 §10.2 的 #4 / #6 / #7 / #8 以及**未来新增的写路径**。
若想让不变量对**所有**写入生效，需要放在数据层，但**不能放在 `writeNode()`**：

- `writeNode()` 是纯底层写，**不知道调用方意图**（改名、回退、导入、profile 写入都走它）；
- 它有 30+ 调用点，在此处拦截会大面积误伤。

**建议落点：`addHtmlFile()` + 一个共享断言**（并补齐绕过它的两条路径）：

```ts
// map-service.ts
async addHtmlFile(userId, nodeId, filename, content,
                  opts?: { allowBindingChange?: boolean }) {
  await this.withWriteLock(userId, async () => {
    const nodeDir = this.nodeDir(userId, nodeId);
    const before = await findPrimaryHtmlFile(nodeDir, nodeId);   // 写前派生主文件
    await fse.ensureDir(nodeDir);
    await fse.writeFile(path.join(nodeDir, filename), content, "utf-8");
    const after = await findPrimaryHtmlFile(nodeDir, nodeId);    // 写后派生主文件
    if (before && after && before !== after && !opts?.allowBindingChange) {
      throw new BindingChangeError({ nodeId, before, after });   // 或改为"复用 before 的文件名"
    }
    const node = await this.readNode(userId, nodeId);
    if (!node.html_files.includes(filename)) node.html_files.push(filename);
    await this.writeNode(userId, node);
  });
}
```

- 调用方按意图显式声明：`page-import` / 分享导入 / 摸底卷自动建页 / `merge_nodes` → `allowBindingChange: true`（它们是有意新增页面）；
  `update_node` / `edit_html` → 不传（默认禁止漂移）。
- **注意覆盖漏洞**：`share-service.ts:331`（直接 `fse.writeFile` + push）与 `map-tools.ts:788-800`（`fse.copy` + `findHtmlFiles` 覆盖）
  **绕过了 `addHtmlFile`**，必须一并改成走统一入口，否则不变量形同虚设。
- 与 §6.2 的关系：§6.2 的 guard 提供"给模型的可执行拒绝信息"（交互层），§11 提供"兜底不变量"（数据层）。
  两者叠加最稳：guard 负责让模型改对，数据层负责让任何路径都漂移不了。

---

## 12. 修复实施计划（已确认，按此执行）

> §6 保留为设计依据与备选对比；**本节是拍板后的执行计划**。
> 原则：**不动数据格式**（不 bump `CURRENT_DATA_VERSION`、不写 migrator），只改**写入语义** + 加**程序化约束** + 补**提示词**。
> 建议按阶段顺序做，每个阶段独立可提交、可回归。

### 12.0 改完后必须成立的不变量

| # | 不变量 | 由谁保证 |
|---|---|---|
| I1 | 任何写入都**不得改变** `findPrimaryHtmlFile()` 的结果，除非调用方显式声明（`allowBindingChange`） | 阶段 2（默认复用）+ 阶段 3（guard）+ 阶段 6（数据层） |
| I2 | `update_node` **未显式传** `html_filename` 时，永远更新当前主文件，**不新增文件** | 阶段 2 |
| I3 | 一旦真的新增了页面，**工具回执必须显式写出**"新增了哪个文件、显示页面是否变化" | 阶段 4 |
| I4 | 模型在做 html 写入时，**被明确告知**"更新已有页面必须沿用现有文件名" | 阶段 5 |

### 12.1 阶段 0：先写失败测试（RED，必做）

直接落 §7 的用例 **1 / 5 / 7 / 8**（`BUG:` 前缀，断言"期望行为"）。先跑一遍确认 RED，再动生产代码。

```powershell
$n20 = "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe"   # 必须 v20.19.1
cd packages\backend; & $n20 --test src/agents/tools.test.ts
```

### 12.2 阶段 1：抽出「单一事实来源」（前置重构，无行为变更）

新增 `packages/backend/src/services/map/html-target.ts`（纯函数 + 纯 fs，无新依赖）：

```ts
export interface HtmlWriteTarget {
  filename: string;            // 本次实际要写的文件名
  isNewFile: boolean;          // 磁盘上不存在 → 会新增文件
  currentPrimary: string | null;
  bindingChanges: boolean;     // 写完后 findPrimaryHtmlFile() 是否改变
}
export async function resolveHtmlWriteTarget(opts: {
  nodeDir: string; nodeId: string; htmlFilename?: string; diskFiles?: string[];
}): Promise<HtmlWriteTarget>;
```

- 判定表 = §6.2 的 8 行矩阵；`htmlFilename` 缺省时 `filename = currentPrimary ?? `${nodeId}.html``。
- **单测**：矩阵 8 行逐行断言（表驱动）。
- **为什么必须先做**：guard（阶段 3）与工具（阶段 2）**必须共用同一个推导**，否则两层规则会漂移——
  这类"文件名派生"问题本仓库已经出过一次（`path-guard.ts:130-171` / 双后缀 bug）。

### 12.3 阶段 2：`update_node` 默认复用当前主文件（让用例 1 转 GREEN）

- 位置：`packages/backend/src/agents/tools/map-tools.ts:633`（`const filename = normalizeHtmlFileName(...)`）
  → 改为 `const target = await resolveHtmlWriteTarget({ nodeDir, nodeId: args.node_id, htmlFilename: args.html_filename, diskFiles })`。
- 同源处理（同一函数即可）：`:682` 回执 `data`、add_intermediate `:919`。
  ⚠️ **merge `:804` 是刻意例外**：合并节点的目录里刚刚复制进各源页，
  "缺省复用当前主文件"会把**某个源页覆盖掉**，所以内容合并页的缺省文件名仍是 `{merged_node_id}.html`
  （并以 `allowBindingChange: true` 显式声明）。见遗留文档 §附-1。
- 行为差异：**仅**影响"节点已有页面但主文件名 ≠ `{nodeId}.html` 且未传 `html_filename`"这一种情况
  → 从"新建 `{nodeId}.html`"变成"**原地更新现有主文件**"。
- 回归：`tools.test.ts:600`（规范名原地覆盖）与 `tools.test.ts:574`（显式改名的保留语义）必须仍绿。
- 兼容性：规范名节点（绝大多数）**零变化**。

### 12.4 阶段 3：guard 程序化检查（拦住"显式写规范名抢绑定"）

- 新增 `guardUpdateNodeHtmlBinding()`（§6.2 有伪代码与全文拒绝文案），接入 `guard.ts:403-427` 的 `guardUpdateNode` 末尾；
  分派表 `guard.ts:495-521` 不变（仍走 `update_node` 分支）。
- 判定式（**全量**，2026-09-19 修正）：`target.bindingChanges`（写前/写后 `findPrimaryHtmlFile()` 对比）。
  早期版本写的是 `target.filename === "${node_id}.html" && currentPrimary !== "${node_id}.html"` —— 漏了
  "字母序排在当前主文件之前的新名字"这条路径，**已弃用**。
- 显式出入口：`switch_display_page: true`（`tools-schemas.ts` 的 `update_node` 新增参数）⇒ guard 放行，
  且工具随后以 `allowBindingChange: true` 调用 `addHtmlFile`，两层语义一致。
- **约束（已核实）**：`GuardResult` 只有 `allowed`/`reason`（`guard.ts:26-29`）→ guard **改不了参数**，
  所以"自动复用"必须在工具内（阶段 2），guard 只负责**拒绝 + 给可执行的下一步**；
  `GuardContext` 带 `userId` + `dataDir`（`guard.ts:12-24`，调用点 `wrapTool.ts:156-162`）→ guard 可以读盘。
- **fail-open**：`dataDir` 缺失 / 读盘异常 → `allowed: true` + `logWarn`，不因基础设施问题拦业务。
- 建议顺手接入 `merge_nodes`（`map-tools.ts:785-806` 会把源页复制进合并目录后按磁盘重算 `html_files`，同型风险）。
- 用例 5 转 GREEN。

### 12.5 阶段 4：写入回执显式告知（可观测性）

- 位置：`map-tools.ts:675-683`。当 `target.isNewFile === true` 时，`display` 追加：

```
已更新「…」：新增页面 general-learn-decompose.html；
⚠️ 节点显示页面已由 learn-decompose.html 切换为 general-learn-decompose.html
```

- 这条是**本轮排查成本的主要来源**：当时回执只说"学习页面已更新"，模型与用户都无法察觉绑定被换。

### 12.6 阶段 5：提示词补齐（⚠️ 必须按 M13 现状落点，不要改 BASE）

> **✅ 2026-09-19 实际落地**（与下表两处偏差，见文末）：
> · `definition.test.ts` 的 `INSTRUCTIONS_CHARS`：**4012 → 4421**（同步了 `plan/tmp/2026-09-18-m13-baseline.md` §9）。
> · `update_node` / `merge_nodes` 的**工具描述**已改（含 `html_filename` 描述与新参数的说明）。
> · `switch_display_page`（update_node）/ `keep_pages`（merge_nodes）是**本次新增的参数**，
>   不只是描述——它们改了 `inputSchema` ⇒ 触发录制 hash 失效（见文末与遗留文档 §1）。
> · **偏差 1**：表项 3 原计划改 `### HTML内容保留规则`（搬来的段落），实际**没有改它**——
>   那会破坏 M13 的"逐字搬运锁"（TC-M13-10）语义；改为在新段落里点明这条规则并追加风险提示。
> · **偏差 2**：原写"不要动 BASE（M13 正在瘦身，改了会和在跑的任务冲突）"——**该理由已过期**：
>   M13 主体已完成（`f510a37`），本次也确实未改 BASE。下次要改 BASE 时无需再顾虑这条。

**冲突提示（重要）**：M13 skill 化已在 `dev` 上把 BASE 的 6 段搬进
`packages/backend/src/agents/skills/html-authoring/definition.ts`，**`### HTML内容保留规则` 就在其中**
（`definition.ts:93-95`，与本次事故那条"每个节点可以有多个HTML文件…"逐字一致）。
而 `update_node` / `create_node` 仍是 **BASE 常驻工具**，同时是 html-authoring 的写白名单成员
（`skills/html-authoring/tool-names.ts:43-49`）。所以规则要分两处落：

| # | 落点 | 改什么 |
|---|---|---|
| 1 | **工具描述**`agents/tools-schemas.ts:` `create_node.html_filename`(:42) / `update_node.html_filename`(:264) | 「**更新已有页面时请传该节点当前 HTML 文件名**（去掉 `.html` 后缀）；留空 = 更新当前主页面；传一个不存在的名字会**新增页面**」——工具描述随工具常驻，最稳 |
| 2 | **`skills/html-authoring/definition.ts` 新增 `### 更新已有页面`** | 编辑 vs 重写该用哪个工具（`edit_html` 小改 / `update_node` 整章重写）+ **必须沿用现有文件名** + 「不要靠新文件名顺手切换用户看到的页面」 |
| 3 | 同文件 `### HTML内容保留规则`（`:95`） | 补一句风险：「多文件可共存，但 `{nodeId}.html` 在展示上有最高优先级；更新已有页面时不要写它，除非确实要新增页面」 |

**必须同步的锁定断言（否则测试会红）**：

- `skills/html-authoring/definition.test.ts:46` `INSTRUCTIONS_CHARS = 4012` —— **精确字符数锁**，
  加字后必须同步更新；`:73-88` 的失败信息还要求同步 `plan/tmp/2026-09-18-m13-baseline.md`。
- `skills/html-authoring-slot.test.ts:94-97` —— 断言这些段"在 skill 里、且不在 BASE 里"；搬动/新增段落要核对着改。
- `definition.test.ts:36-44` `MIGRATED_HEADINGS` —— 新增段落不影响该列表，但**不要改动已有 7 个标题文字**。

**不要动**：`context-prompts.ts` 的 `BASE_SYSTEM_PROMPT`（M13 正在瘦身，改了会和在跑的任务冲突）。
`context-prompts.ts:328-334` 的旧 `### 更新已有介绍页`（属 `SINGLE_FILE_INTRO_PROMPT`）可保留作单文件模式的补充。

### 12.7 阶段 6（建议做）：数据层不变量 + 归档

> **✅ 2026-09-19 实际落地**：`addHtmlFiles()`（新增，`addHtmlFile` 成为它的单文件封装）带
> `opts.allowBindingChange` 不变量 + `BindingChangeError`；**检查在建页之前**，被拒的写入不落盘。
> 两条绕过路径已收口：`share-service.ts` 改走 `addHtmlFiles`，`map-tools.ts` 的合并复制改走
> `addHtmlFiles` + 显式登记（不再 `findHtmlFiles` 重扫）。**归档方案（§2.8-C）未做**，列为遗留。
> 有意新增页面的调用点（合并、导入）显式传 `allowBindingChange: true`；
> `page-import` / 摸底卷建页因为目标是**空节点目录**，不变量天然不触发。

- 按 §11 给 `addHtmlFile()` 加 `opts.allowBindingChange` 与 `BindingChangeError`；
  有意新增页面的路径显式传 `true`（page-import / 分享导入 / 摸底卷自动建页 / `merge_nodes`）。
- **必须一起收口两条绕过路径**（否则不变量形同虚设）：
  `share-service.ts:331`（直接 `fse.writeFile` + push）、`map-tools.ts:788-800`（`fse.copy` + `findHtmlFiles` 全量覆盖）。
- **可选（§2.8-C 归档方案）**：把"保留旧文件"从"平级多页共存"改为 `nodes/{id}/archive/`，
  并在 `routes/pages.ts` 的 `servePage` 加 fallback（顶层找不到 → 去 `archive/` 读），保住已分享链接，
  同时让 `html_files` 回归"一节点一页"。
  ⚠️ 关键：展示主文件来自**磁盘列举**（`findHtmlFiles` 非递归扫顶层），所以**只从 `html_files` 删条目没用**，必须移出目录。

### 12.8 阶段 7：存量处理（§5 的 6 个双文件节点）

逐个人工判定，判定标准：**"旧文件是否还有被引用/收藏的可能"** → 有则归档，无则经用户确认后删除并从 `html_files` 移除。

> **2026-09-19 只读核对结果**（SSH 实测线上 `data/default`，**未执行任何删除**）；
> 处置建议与删除清单见 [`../tmp/todo/2026-09-19-binding-drift-leftovers.md`](../tmp/todo/2026-09-19-binding-drift-leftovers.md) §4。

| 节点 | 文件（实测大小 / title） | 显示页（实测） | 处置建议 |
|---|---|---|---|
| `general-learn-decompose` | 仅剩 `general-learn-decompose.html`（41865B） | 同左 | ✅ **无需数据修复**（孤儿页已于 `d043615` 清理） |
| `general-learn-shortcut` | `general-learn-shortcut.html`(33258B) / `learn-shortcut.html`(29090B) | 规范名（33258B） | 两页 title 相同 ⇒ 非显示页是导入期旧副本 → 建议删（待确认） |
| `math-cube-nets-threethree-demo` | `math-cube-nets-33-demo.html`(30103B) / `math-cube-nets-threethree-demo.html`(35597B) | **规范名**（35597B，字母序不参与） | 同标题 ⇒ 建议删 `…-33-demo.html`（待确认）。原文档问"规范名是否被字母序压后"——**已实测：规范名存在即优先，不存在此问题** |
| `money-management` | `financial-literacy.html`(37660B, title 财商素养) / `financial-management.html`(26104B, title 财务管理能力) | `financial-literacy.html`（无规范名 ⇒ 字母序） | 合并节点 → 走 §13.7 路线 A/B（待拍板） |
| `analogy-thinking` | `analogical-reasoning.html`(29634B, title 举一反三的能力) / `transfer-thinking.html`(27561B, title 举一反三（类比迁移）) | `analogical-reasoning.html`（字母序） | 节点 label 与显示页标题**对不上** ⇒ 同上（待拍板） |
| `science-stevenson-replace-sun-intro` | `stevenson-replace-sun.html`(50179B) / `stevenson-replace-sun.html.html`(50189B) | `stevenson-replace-sun.html`（无规范名） | 双后缀名含两个点，页面路由 `ROOT_FILE_NAME_REGEX` 拒绝 ⇒ **本来就打不开**；建议删除并摘掉 `html_files` 引用（待确认），属另一个已知 bug |

**不要批量删**（不可逆；虽然 git 历史与"历史回退"都在，仍是用户数据）。

### 12.9 明确不做

- ❌ 不把 schema 改回"一节点最多一个 HTML"（§2.7）；不 bump `CURRENT_DATA_VERSION`；不写 migrator。
- ❌ 不删 `viz/` legacy 路由（`pages.ts:64-74` 仍服务老节点的 viz 文件）。
- ❌ 不批量清理历史文件；不改 `readFullMap` 的展示语义（除非采纳 §6.5 方案 B，需另立任务）。

### 12.10 提交拆分与验证

建议拆 4 个 commit（便于回滚与 review）：

1. `refactor(map): 抽出 resolveHtmlWriteTarget（页面写入目标单一事实来源）` —— 纯重构 + 表驱动单测
2. `fix(map): update_node 未传文件名时复用当前主文件 + guard 拒绝隐式抢占绑定 + 回执告知` —— 含 `BUG:` 用例转正
3. `docs(skill): html-authoring 补「更新已有页面」规则与文件名硬规则（同步字符锁）`
4. `fix(map): addHtmlFile 加绑定不变不变量 + 收口绕过路径（可选）`

验证（Windows，务必用 v20.19.1）：

```powershell
$n20 = "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe"
cd D:\work_dir\knowledge_map
& $n20 scripts/test.mjs smoke        # 开发时快速圈
& $n20 scripts/test.mjs pre-commit   # 提交前全量（含 skills 槽位/定义锁用例）
```

线上核对（重启后端后，`bash scripts/restart.sh`）：

```bash
curl -s http://180.76.60.240:5173/api/map/default \
  | python3 -c "import sys,json;n=json.load(sys.stdin)['nodes']['general-learn-decompose'];print(n['html_file'], n['html_files'])"
# 期望：html_file 仍为 general-learn-decompose.html；修复后再做整章重写不应新增任何文件
```

### 12.11 风险与回滚

| 风险 | 缓解 |
|---|---|
| guard 误拦（正常更新被拒） | 判定式只覆盖"写规范名 + 当前主文件非规范名"这一种；`fail-open`；拒绝文案给出两种可行改法 |
| 阶段 2 改变既有行为 | 只影响"未传 `html_filename` 且主文件非规范名"的节点（线上 43 个）；规范名节点零变化；用例 2/3/6 回归 |
| merge 接入 guard 影响合并流程 | 合并是结构操作，可先不接；接了则必须有"源页复制"用例覆盖 |
| 阶段 6 触碰 share/merge 写路径 | 单独 commit，可独立 revert；不改导入产物格式 |
| 与在跑的 M13 任务冲突 | 阶段 5 严格按 §12.6 的落点，不碰 `BASE_SYSTEM_PROMPT`；`definition.ts` 改动需与 M13 负责人对齐字符锁 |

**回滚**：四个 commit 相互独立，`git revert` 任意一个即可；无数据迁移 → 无需数据侧回滚。

### 12.12 附加工作项（可选阶段 8）：`merge_nodes` 的"合并"语义错配

> 与 §12 的绑定漂移**同根**（都没有"显式绑定"、多页在 UI 上都不可见），但入口不同，故单列。
> 完整证据与修法见 §13。建议排在阶段 1–4 之后，因为它会复用 §12.2 的 `resolveHtmlWriteTarget()`。
>
> **✅ 2026-09-19 落地情况**：M1 / M2 / M3 / M4 **全部已实现并有测试**。
> M-1~M-4 四个用例均已落地（M-1 在 `guard.test.ts` 的 merge 组，M-2/M-3/M-4 在 `tools.test.ts` 的
> `merge_nodes 页面语义` 组）。
> **M3 的实际形态**：`merge_nodes` 收窄为**纯结构**（去掉 `html` / `html_filename`，旧形状显式报错并
> 指路），新增 **`combine_pages`**（内容整合：`html` 必填 → 一页 `{merged_node_id}.html`）；
> 两者共用 `tools/map-merge.ts` 的骨架。**代价**：BASE 工具集 20 → 21 ⇒ 全部装配字节锁与
> `prompt_hash` 再变一次（录制需重录，见遗留文档 §1）。
> M4 的"同名唯一化"选定为 `{base}-{n}.html`（`intro.html` → `intro-2.html`），
> 并把已被占用名字（含目标目录里的历史孤儿页）都计入唯一化判断，避免静默覆盖。

| # | 改动 | 落点 | 备注 |
|---|---|---|---|
| M1 | 描述改写 + 回执告知（最小成本） | `map-tools.ts:697`（描述）/ `:832`（回执） | 明说"默认**不合并内容**、会留下多页、**用户只看到第一个**" |
| M2 | guard：源页 ≥2 且未传 `html` → **拒绝**（要求"传 `html` 做内容合并"或"显式 `keep_pages: true` 只整理结构"） | `guard.ts` 新增 `guardMergeNodesPageIntent`，接 `guardMergeNodes`（`:430-445`）末尾 | 与 §6.2 同构；guard 不能改参数，只能拒绝+给可执行指令 |
| M3 | （可选，最彻底）拆工具：`merge_nodes`（纯结构、不动 HTML）+ `combine_pages`（内容合并 → 写 `{merged_node_id}.html`） | 新增工具 + 装配表 + 写白名单 | ⚠️ 需同步 M13 的 `skills/html-authoring/tool-names.ts`、`assembly-table.ts`、`tool-slots.ts`；需产品拍板 |
| M4 | 修 3 个确定性问题 | `:791` 同名静默跳过 → 唯一化重命名 + 告警入回执；`:799` 不再用 `findHtmlFiles` 全量重算 `html_files`；`:780` 不再把 `page:*` 硬写成 `knowledge` | 可独立提交、独立测试 |

配套 TDD 用例（并入 §7）：

| # | 用例 | 断言（修复后） |
|---|---|---|
| M-1 | 两个源节点各有 1 页、**不传 `html`** 调 `merge_nodes` | 被 M2 拒绝；M3 落地后必须显式 `keep_pages: true` |
| M-2 | 两个源节点存在**同名**文件（都叫 `intro.html`） | 不静默丢弃：唯一化重命名（`intro-2.html`）且回执列出全部页面 |
| M-3 | 源节点是 `page:intro` | 合并后 `node_type` 不被硬写成 `knowledge` |
| M-4 | 合并回执 | 必须含"保留 N 个页面 + 用户只能看到哪一个" |

---

## 13. 同根的第二个入口：`merge_nodes` 的"合并"是**结构级**，不是**内容级**

### 13.1 现象与结论

用户说"合并"，期望的是**把两个页面的内容合成一页**；实际发生的是**节点级合并 + 源页 HTML 原样堆叠**，
合并后节点挂着 N 个页面、UI 只显示其中一个 → 用户看到的就是"内容丢了"。

**结论：不是模型"理解错"，而是工具从名字、描述到必填参数都把"合并"定成了结构合并**——
内容整合只是一个**可选**参数，而"会留下多页、用户只看得到一页"这个后果**全链路没有任何一处被说出来**
（既不在描述里，也不在回执里，也不在提示词里）。

### 13.2 证据链

**① 工具描述就把语义定成"节点 + HTML 文件归并"**（`packages/backend/src/agents/tools/map-tools.ts:697`，线上实跑代码 `308aa63` 逐行一致）：

> 「合并多个兄弟节点为一个节点。源节点移入回收站（可恢复），**子节点和HTML文件归并到合并节点**。
> **当某节点下子节点过多时**，合并语义相近的子节点。」

定位是"整理过多子节点"的**结构**工具，并且**明确承诺 HTML 文件会被归并**（= 允许多页共存）。
系统提示词里的口径同样如此（`context-prompts.ts:197-198`：「当某节点下子节点过多（>10个）时，合并相近兄弟或建中间分组」）。

**② 内容合并是可选参数**：
- `html` 描述 =「合并后节点的HTML body片段（**可选**），可整合各子节点内容」（`:705`）
- `required: ["node_ids", "merged_node_id", "merged_node_label"]`（`:708`）→ **不传 `html` 完全合法**，而且是最省事路径。

**③ 实现就是"逐个 copy 文件 + 按磁盘全量重算"**（`:785-800`）：
把每个源节点目录里所有 `.html` 原样复制进合并节点（保留原文件名），
再 `mergedNode.html_files = await findHtmlFiles(mergedDir)`；内容合并那一段的注释直白写着 `// Write optional HTML`（`:802-807`）。

**④ 线上那次（用户只说了"合并"）的原始参数只有 3 个键**
（会话 `s_20260824_142149_899`，日志 `llm-raw-logs/s_20260824_142149_899-知识地图一级目录整理方案.log`）：

```json
39. merge_nodes (call_00_D8sIoJLgAmUYAv50Zv4x5194)
    { "node_ids": ["analogical-reasoning","transfer-thinking"],
      "merged_node_id": "analogy-thinking", "merged_node_label": "举一反三（类比迁移）" }

40. merge_nodes (call_01_sSxsr5Ax8NtdiaS4C8RF4250)
    { "node_ids": ["financial-management","financial-literacy"],
      "merged_node_id": "money-management", "merged_node_label": "财商素养" }
```

**没有 `html`、没有 `html_filename`** → 纯结构合并，零内容整合。（同一 turn 里另一个 `merge_nodes` 调用同样只有 3 个键。）

**⑤ 字节级证明"根本没做内容合并"**：

```
nodes/analogy-thinking/analogical-reasoning.html   md5 805b0340…  ==  nodes/_trash/analogical-reasoning/analogical-reasoning.html
nodes/money-management/financial-literacy.html     md5 581f8041…  ==  nodes/_trash/financial-literacy/financial-literacy.html
```

→ 合并节点里的页面就是**源页面原样拷贝**。

**⑥ 工具回执一字未提"页面堆叠"**（`:832`）：

> `已合并2个节点为「举一反三（类比迁移）」`

模型和用户都无从知道"这节点现在有 2 个页面、你只能看到第 1 个"。

### 13.3 由语义错配直接产生的三个坏结果（线上实测）

| 结果 | 证据 |
|---|---|
| **`node_type` 被硬编码成 `knowledge`**（`:780`），但挂的是 intro 页面 | `analogy-thinking`、`money-management` = `node_type=knowledge`；未被合并过的 `general-learn-shortcut`、`math-cube-nets-threethree-demo` 仍是 `page:intro` |
| **标签与显示页对不上** | `analogy-thinking` label=「举一反三（类比迁移）」（= 第二页标题），UI 显示的是字母序第一的 `analogical-reasoning.html`，其 `<title>`=「举一反三的能力」→ 名字与内容不匹配（`money-management` 恰好匹配） |
| **第二页在 UI 无任何入口**（§2.8 已审计：地图/Tab/节点搜索/内容搜索都只开第一页） | `transfer-thinking.html`、`financial-management.html` 用户永远打不开 → 等同于内容丢失 |

### 13.4 同源的两个确定性问题（顺带发现）

1. **同名文件静默跳过**（`:791` `if (!await fse.pathExists(destPath))`）：两个源节点若有同名文件（如都叫 `intro.html`），
   **第二个被静默丢弃**——不报错、不告警、不合并 → **静默丢内容**。
2. **`html_files` 用 `findHtmlFiles` 全量重算**（`:799`）：会把源节点目录里的**任何** html（含历史孤儿）都升格为合并节点的"页面"——与本次事故同型。

### 13.5 责任归属

- **主要是工具/提示词的锅**：中文"合并"天然两义（合结构 / 合内容），而这个工具的名字、描述、必填参数**全部指向结构合并**，
  内容合并只是可选，且没有任何一步强制模型表态或告知用户"我保留了 N 个页面、你只看得到 1 个"。
- **次要是 LLM 的锅**：它选"不传 `html`"是**符合工具契约的最省事路径**（不算幻觉），但合并完成后没有向用户说明实际发生了什么。

### 13.6 修复选项（低 → 彻底）

| # | 改动 | 效果 |
|---|---|---|
| **1** | **改描述 + 改回执**（最小成本）：描述补「**结构整理**：HTML 页面默认**不合并内容**，各源页原样保留为多页面，而**用户只能看到第一个**；若用户意思是"把两页内容合成一页"，必须传 `html`（整合后正文）+ `html_filename`（建议 = `merged_node_id`）」；回执改成「已合并 2 个节点为「X」；**保留 2 个页面**：a.html、b.html（用户只能看到 a.html）」 | 当场消除歧义，用户也看得见 |
| **2** | **加 guard 强制表态**：源节点有 ≥2 个不同页面且未传 `html` → **拒绝**，文案二选一：「传 `html` 做内容合并」或「显式传 `keep_pages: true`（确实只整理结构）」 | 杜绝"静默变成多页节点" |
| **3** | **拆成两个工具**（最彻底）：`merge_nodes`（纯结构，**明确不动 HTML**）+ `combine_pages`（内容级：N 页 → 一页 `{merged_node_id}.html`） | 名字不再二义，两种意图各有明确工具 |
| **4** | **顺手修 3 个确定性问题**：见 §13.4 / §12.12-M4 | 消除静默丢内容 / 孤儿升格 / 类型错配 |

### 13.7 已存在的 2 个合并节点怎么处置（**待拍板，本次未动**）

好消息：**源节点都还在回收站里**——
`nodes/_trash/analogical-reasoning/`、`nodes/_trash/transfer-thinking/`、`nodes/_trash/financial-literacy/`、`nodes/_trash/financial-management/`
（`nodes/_trash.json` 有记录：`{"id":"financial-literacy","label":"财商素养","deleted_at":"2026-09-18T04:46:00.710Z"}`、
`{"id":"analogical-reasoning","label":"举一反三的能力","deleted_at":"2026-09-18T04:46:00.489Z"}`）→ 两条路都可行：

- **路线 A（un-merge）**：从回收站恢复 4 个源节点、删掉 `analogy-thinking` / `money-management`
  → 回到"一节点一页"，但丢掉"整理"的成果（子节点的挂载关系要重挂）。
- **路线 B（补做内容合并，推荐）**：让 agent 把两页内容整合成一页，写成 `{merged_node_id}.html`
  （`analogy-thinking.html`、`money-management.html`），再把旧的两个文件按 §12.8 的方式删掉
  → 既保留整理成果，又回到"一节点一页"。
  ⚠️ 但**建议先落地 M1/M2**（描述 + guard），否则下次让它合并还会重演。

### 13.8 与本文档其它章节的关系

| 关系 | 说明 |
|---|---|
| 同一根因 | 两者都源于"**没有显式绑定字段 + 多页在 UI 上不可见**"（§2.1/§2.8）；只是一个从 `update_node` 隐式新建进入，另一个从 `merge_nodes` 堆叠进入 |
| 共用机制 | M2 的 guard 与 §6.2 同构；M4 的 `html_files` 收口与 §11 的数据层不变量同一落点 |
| 共用验证 | M-1~M-4（§12.12）与 §7 的用例一起进 `smoke` / `pre-commit` |
| 共用存量处理 | §13.7 的删旧文件步骤 = §12.8 的同一套做法（先快照、再摘 `html_files` 引用、再删文件、再提交） |

---

## 附录 A：证据文件清单

| 类型 | 路径 / 命令 |
|---|---|
| 会话记录 | 线上 `data/default/chat-sessions/s_20260918_232034_036_0002.json`（24 条消息） |
| Agent trace | 线上 `data/default/traces/agents/s_20260918_232034_036_0002.jsonl`（5998 事件，12 turns） |
| LLM 原始日志 | 线上 `data/default/llm-raw-logs/s_20260918_232034_036_0002-学习难题拆解：补齐小知识.log`（9386 行；工具参数在第 3744–3755 行） |
| git 快照 | 线上 `data/default`（`0c2dcd8` = 翻转点，`ea7f0c3` = 其前一个快照） |
| 节点文件 | 线上 `data/default/nodes/general-learn-decompose/`（`stat` 的 Birth 时间见 §3.3） |
| 现网 API | `GET http://180.76.60.240:5173/api/map/default`、`GET /api/pages/default/general-learn-decompose/{learn-decompose,general-learn-decompose}.html` |

## 附录 B：关键代码位置速查

| 关注点 | 位置 |
|---|---|
| node.json schema（无绑定字段） | `packages/shared/src/schemas/map.ts:117-132` |
| 主页面派生规则 | `packages/backend/src/services/map/html-files.ts:20-38` |
| 读时覆盖 html_files / 计算 html_file | `packages/backend/src/services/map-service.ts:306-311` |
| 写页面（只写不删） | `map-tools.ts:615,633,671` / `map-service.ts:394-405` |
| 文件名规范化（回落 nodeId） | `packages/backend/src/agents/path-guard.ts:153-171` |
| 工具描述（缺"沿用原名"） | `packages/backend/src/agents/tools-schemas.ts:264` |
| guard 契约与分派 | `packages/backend/src/agents/guard.ts:12-29,403-427,495-521` |
| guard 调用与拒绝回灌 | `packages/backend/src/agents/wrapTool.ts:156-199` |
| 提示词（保留规则 / 两种模式 / 更新已有介绍页） | `packages/backend/src/agents/context-prompts.ts:200-201,255-265,267-334` |
| 注入"页面文件" | `packages/backend/src/agents/context.ts:465-466` |
| 导入路径（保留原名） | `packages/backend/src/services/share-service.ts:327-334` |
| 单页导入（派生规范名） | `packages/backend/src/routes/page-import-routes.ts:12,67` |
| 前端使用 html_file | `packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx:1021,2089,2118` |
| 相关既有测试 | `packages/backend/src/agents/tools.test.ts:574,600`、`packages/backend/src/test-cases/36-multi-html-preserve/case.json` |
| 相关文档 | `docs/数据schema设计/数据模型与Schema.md:199,262,640`、`docs/UI功能设计/知识节点HTML页面生成与查看.md:16,59` |
| **`merge_nodes` 实现**（§13） | `packages/backend/src/agents/tools/map-tools.ts:696-838`；描述 `:697`、`html` 可选 `:705`、`required` `:708`、`node_type` 硬编码 `:780`、复制源页 `:785-795`、同名静默跳过 `:791`、`html_files` 全量重算 `:799`、`// Write optional HTML` `:802-807`、回执 `:832` |
| **`merge_nodes` 线上调用参数**（§13.2-④） | 线上 `data/default/llm-raw-logs/s_20260824_142149_899-知识地图一级目录整理方案.log`（`call_00_D8sIoJLgAmUYAv50Zv4x5194` / `call_01_sSxsr5Ax8NtdiaS4C8RF4250`，均只有 3 个键） |
| **"没做内容合并"的字节级证据**（§13.2-⑤） | `nodes/analogy-thinking/analogical-reasoning.html` md5 `805b0340…` == `nodes/_trash/analogical-reasoning/…`；`nodes/money-management/financial-literacy.html` md5 `581f8041…` == `nodes/_trash/financial-literacy/…` |
| **合并源节点可恢复性**（§13.7） | 线上 `data/default/nodes/_trash/{analogical-reasoning,transfer-thinking,financial-literacy,financial-management}/` + `nodes/_trash.json` 的 `deleted_at` 记录 |
| **线上实跑代码版本** | `/root/project/knowledge_map` @ `308aa63`（2026-09-18 21:34）；§13 引用的描述与 `required` 与该版本逐行一致 |
| **线上数据修复的现场证据**（§12.8 已执行） | 快照 tag `pre-fix-orphan-learn-decompose-20260919` → `d18f708`；备份 `/root/backups/kw-orphan-fix-20260919-113712.tgz`；提交 `d043615`；修复后 `/api/map/default` 的 `html_files` 只剩 `general-learn-decompose.html` |
