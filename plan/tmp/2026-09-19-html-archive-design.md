# HTML 归档方案设计 + 测试用例清单（bug md §2.8-C）

> **状态**：设计稿，**未实施**（2026-09-19）
> **范围**：只解决「一个节点目录里有多个 `.html` ⇒ 展示页靠派生规则隐式决定」这一条根因的**清理机制**。
> 本文档**只写文档，不改任何源码/测试/配置**。
>
> **依据文档**：
> - `plan/bug追踪/bug-update_node-隐式新建页面导致绑定漂移.md`（下称 **bug md**）：§2.1 / §2.2 / §2.8（A 消费面审计、B 旧模型已移除、C 归档方案的动机）/ §6.5 / §10.2（9 条写路径）/ §12.7（归档列为遗留）/ §12.9（明确不做）/ §13（merge 同根）
> - `plan/tmp/todo/2026-09-19-binding-drift-leftovers.md`（下称 **遗留文档**）：§1（录制失效账目）/ §2（M3 已落地）/ §3（§13.7 待拍板）/ §4（存量删除清单）/ §5（§6.5 显式绑定另立任务）/ §6（**归档未做**）/ 附（三处刻意偏离）
>
> **本文档中所有 `file:line` 均为 2026-09-19 在本工作树实际读到的行号**。与 bug md 中记录的行号有出入的地方，以本文档为准（代码在 §12 落地后已移位；例如 bug md 写 `writeNode():240`，实际现在是 `map-service.ts:247`）。

---

## 0. TL;DR（结论先行）

1. **推荐：方案 A（归档机制）必做，方案 B（新增页面 = 新建节点）只取"提示词层面的默认建议"，二者不是二选一。**
   A 是**机制**（解决"存量多页 + 已分享链接"），B 是**策略**（降低未来多页产生的概率）。B 若做成硬约束（删 `switch_display_page`、改 schema）会与已落地的 §12.4 语义冲突，代价大于收益。
2. **归档 = `nodes/{id}/archive/` + 页面路由 fallback**，URL 形状**完全不变**（`/api/pages/{userId}/{nodeId}/{fileName}`），所以老链接天然仍 200。
3. **归档能力放在数据层**：新增 `MapService.archiveHtmlFile[s]()`（与 `addHtmlFile` 并列，复用同一把 `withWriteLock`），**不新增 agent 工具**（新增工具会改 `inputSchema` ⇒ `computePromptHash` 失效 ⇒ 又要重录；遗留文档 §1 已积压约 55 份旧 hash 录制）。
4. **存量迁移脚本必须先 dry-run、必须显式白名单、默认跳过合并节点**（`analogy-thinking` / `money-management` 的第二页是**内容页**，归档它们等于隐藏内容，属 §13.7 待拍板范围）。
5. **不 bump `CURRENT_DATA_VERSION`**：`node.json` / `map.json` 的字段形状与类型零变化（`html_files: string[]` 语义收窄、形状不变），`archive/` 是**磁盘布局约定**而非版本化 schema。登记进 `docs/数据schema设计/数据格式 兼容升级方案.md:126` 的「兼容扩展登记（不递增版本，不触发 migrator）」表即可。
6. **发现 3 处必须处理/必须记录的冲突**（详见 §4.6、§4.7）：
   - `history-routes.ts:154-162` 的 html 检测是**前缀匹配（等价递归）**，归档文件会被算成"节点页面"，且 `:168` 还把它当 `html_file[0]` ⇒ **必须改**；
   - `history-routes.ts:168` 用 `htmlFiles[0]`（字母序）而非派生规则，**这本来就是个既有不一致**（bug md §2.2 的规则没被它遵守）；
   - `share-service.ts:132-157` / `:195` 的导出导入天然排除 `archive/`（顶层 readdir + `parts.length === 3`）⇒ **接受**，但要加测试锁住，防止将来有人改成递归时静默改变语义。
7. **测试重点**：`html-archive` 数据层不变量（8 条）、页面路由 fallback（6 条）、迁移脚本幂等（6 条）、历史预览真实路由（2 条，**新文件**，因为现有 `history-routes.test.ts` 是复制了一份 handler 在测自己）。归档**不动 agent 行为** ⇒ **不新增 `test-real/` 用例**（原因见 §6.2）。
8. **⚠️ 跨文档更正（2026-09-19，主 agent 裁定）**：本文档 §1.3 / §4.6 / 附录 A-7 里"归档**连带修掉**『搜到 A 页、打开 B 页』"的表述**过度声称，不成立**，已按
   [`2026-09-19-content-search-open-file-design.md`](./2026-09-19-content-search-open-file-design.md) §9.5 的论证更正：
   - 那个 bug 的根因在**前端点击路径**（`NodeSearch.tsx:253` 把 `r.htmlFile` 丢掉、只回传 `nodeId`），**归档一行都不碰点击路径**；
   - 归档只是"让被归档的文件**不再进索引**"，于是**对被归档的那些节点**错配消失；但**多页顶层节点会继续存在**
     （`update_node` + `switch_display_page` 本来就会新增第二页；`merge_nodes` 的 `keep_pages`、ZIP 导入都天然产生多页），
     这些节点的错配原样复现；
   - 结论：**两份设计必须各自独立排期**，谁也不能替代谁。归档侧的 T-S2 断言仍然有效，但它的口径应读作
     "**对被归档的节点**，同一关键词只剩主页面一条"，不是"修掉了这个 bug 类"。

---

## 1. 现状与问题（代码事实）

### 1.1 展示页是"读时派生"的

```ts
// packages/backend/src/services/map/html-files.ts:20-27
export async function findHtmlFiles(nodeDir: string): Promise<string[]> {
  const files = await fse.readdir(nodeDir);          // ① 非递归：只看节点目录**顶层**
  return files.filter((f) => f.endsWith(".html")).sort();   // ② 字母序
}

// :36-41 —— 唯一事实来源（纯函数）
export function pickPrimaryHtmlFile(files: readonly string[], nodeId: string): string | null {
  if (files.length === 0) return null;
  const defaultName = `${nodeId}.html`;
  if (files.includes(defaultName)) return defaultName;   // ③ 规范名优先
  return files[0];                                       // ④ 否则字母序第一
}
```

两个消费点：

| 位置 | 行为 |
|---|---|
| `packages/backend/src/services/map-service.ts:313-318`（`readFullMap`） | 用**磁盘顶层列举**覆盖 `html_files`（内存行为，不写盘），并用 `findPrimaryHtmlFile` 算出单数 `html_file` |
| `packages/backend/src/services/map/html-target.ts:52-77`（`resolveHtmlWriteTarget`） | 写侧用同一套规则推导"这次写哪个文件 + 会不会换掉用户看到的页面" |

**关键推论（决定归档怎么做）**：展示页来自**磁盘目录列举**，不是来自 `node.json` 的 `html_files`。所以**只把条目从 `html_files` 数组里删掉没用**——文件还在顶层，就还在参与 `{nodeId}.html` 优先与字母序兜底。要真正"退场"，必须**把文件移出节点目录顶层**。这正是 `archive/` 方案的唯一支点（bug md §2.8-C）。

### 1.2 谁在写 `html_files`（bug md §10.2 的 9 条路径，按当前代码重核）

| # | 路径 | 当前位置 | 文件名由谁定 | 现状 |
|---|---|---|---|---|
| 1 | `create_node` | `agents/tools/map-tools.ts:142`（`html_files: [normalizeHtmlFileName(...)]`）、`:151` | 代码 | 新节点，无旧页 |
| 2 | `update_node` | `agents/tools/map-tools.ts:649-653`（`resolveHtmlWriteTarget`）→ `:696`（`addHtmlFile`，带 `allowBindingChange: args.switch_display_page === true`） | 代码：缺省复用当前主文件 | 本次事故路径，**已修** |
| 3 | `edit_html` | `agents/tools/html-tools.ts:496` → `addHtmlFile` | 现有主文件（同名） | push 是 no-op |
| 4 | `merge_nodes` | `agents/tools/map-merge.ts:135,141`（`findHtmlFiles` 已改为显式登记）→ `:157`（`addHtmlFiles(..., { allowBindingChange: true })`） | 代码 | 有意多页 ⇒ **归档候选的"内容页"来源** |
| 5 | `add_intermediate_node` | `agents/tools/map-tools.ts:950-956` | 代码 | 新节点 |
| 6 | ZIP / 分享导入 | `services/share-service.ts:334-341`（已收口到 `addHtmlFiles`，`allowBindingChange: true`） | 代码：**保留包内原文件名** | 多页共存的历史来源（`learn-decompose.html`、`learn-shortcut.html` 等） |
| 7 | 单页导入路由 | `routes/page-import-routes.ts:62-74` | 代码：强派生 `{nodeId}.html` | 仅限空节点 |
| 8 | 摸底卷自动建页 | `agents/tools/learning-tools.ts:583-587` | 代码 | 新节点 |
| 9 | `combine_pages`（新） | `agents/tools/map-tools.ts:849-853` | 代码：缺省 `{merged_node_id}.html` + `allowBindingChange: true` | 新节点目录此刻为空 |

唯一写入口仍是 `MapService.writeNode()`（`services/map-service.ts:247`）；数据层不变量在 `addHtmlFile`（`:408-416`）→ `addHtmlFiles`（`:421-454`，不变量判定 `:432-440`，`BindingChangeError` 在 `map/html-target.ts:106-117`）。

### 1.3 消费面审计（在 bug md §2.8-A 基础上补两个漏点）

| 消费面 | 位置 | 归档后的影响 |
|---|---|---|
| 前端非测试代码读 `html_files`（复数） | **0 命中**（已复核：`packages/frontend/src` 下所有 `html_files` 命中都在 `*.test.tsx` fixture 里） | 无 |
| 地图 📄 / 右键打开页面 | `KnowledgeMap.tsx:2118,2362`（`ctxNode.html_file`） | 无（仍是单数派生） |
| 节点搜索（标题） / TabBar / PageViewer | 用 `html_file` / tab URL | 无 |
| **内容搜索（正文）** | `services/content-search-service.ts:139-165`：**按 `readFullMap().nodes[nodeId].html_files` 逐文件出条目**；有测试锁 `routes/search-routes.test.ts:125-150`（"多 html_files 节点 → 每个文件独立条目"） | 归档页**不再被索引** ⇒ **对被归档的节点**，错配（"搜到 A 页、打开 B 页"）随之消失；⚠️ 但**不等于修掉该 bug 类**（点击路径 `NodeSearch.tsx:253` 仍丢文件名、未归档的多页节点仍会错配），见 §0 第 8 条更正 |
| 历史预览 | `routes/history-routes.ts:152-170` | ⚠️ **会误把归档文件当页面**（前缀匹配 + `htmlFiles[0]`）⇒ 必须改，见 §4.6 |
| 聊天里的页面链接 | `ChatPanel.tsx` → `onOpenPage(link)`，`MessageContent.tsx:27-45` 拦截 `/api/pages/...` | 归档页**仍能打开**（URL 不变） |
| ZIP 导出 / 导入 | `services/share-service.ts:132-157`（顶层 readdir）、`:195`（`parts.length === 3`） | 归档页**不进 ZIP**（有意） |
| 版本轮询（Scheme C） | `hooks/usePageVersionPoller.ts:60-118` + `routes/pages.ts:89-134`（`BATCH_FILE_REGEX` 只允许顶层或 `viz/`） | 归档页 tab 的 version 恒为 `null` ⇒ `baseline.get(key) !== next` 不成立 ⇒ **不触发 `onStale`（不会刷新风暴），但也不再自动刷新**（P2 可选修） |
| **【补漏 1】主页面校验旁路** | `agents/agent-flow.ts:1598-1599`：`readdir` + `find(f => f.endsWith(".html") && !f.startsWith("viz"))` —— 这是**第二套"找主页面"规则**（未排序、未用 `pickPrimaryHtmlFile`） | 非递归 ⇒ 归档后仍只取顶层，**当前无害**；建议顺手加注释或改用共享 helper（P2） |
| **【补漏 2】真机测试助手** | `test-real/_helpers.ts:105-116`（`assertHasHtmlFile`：节点目录顶层至少一个 `.html`） | 归档不变量保证"至少留一个顶层页" ⇒ 不受影响；若将来允许归档唯一页面，这里会红（见 §2.1 I5） |

### 1.4 与归档方案直接冲突的"硬编码顶层扫描"清单

| # | 位置 | 冲突 | 取舍 |
|---|---|---|---|
| C-1 | `routes/history-routes.ts:154-162` | `f.startsWith("nodes/{id}/") && f.endsWith(".html")` —— **前缀匹配 = 递归**；`nodes/{id}/archive/old.html` 会命中，且 `.map(f => f.split("/").pop())` 把 `archive/` 前缀丢掉 | **必须改**：限定"恰好 3 段路径"。理由：`archive/old.html` 的 basename 排字母序往往最靠前（`a` < 多数名字），`htmlFiles[0]` 会把**归档页当成该 commit 的当前页面**显示 |
| C-2 | `routes/history-routes.ts:168` | `html_file: htmlFiles[0]`（字母序）而**不是** `pickPrimaryHtmlFile` | **顺带修**（同一个 commit）：这是既有不一致，且归档议题会放大它 |
| C-3 | `services/share-service.ts:132-157` | 只看顶层 readdir | **接受**：archive 不导出。加测试锁死（`share-service.test.ts` 已有 `viz/` 不导出的同型断言 `:143-150`） |
| C-4 | `services/share-service.ts:195` | `parts.length === 3` 才认 html | **接受**：ZIP 里 `nodes/{id}/archive/x.html`（4 段）被忽略。加测试锁死 |
| C-5 | `services/map-service.ts:583`（`renameNodeId`） | 只重写 `movedNode.html_files` 里顶层页内的 `/api/pages/{oldId}/...` | **接受 + 记录**：节点改 id 后老链接本来就全死（URL 里含 nodeId），归档页不重写无额外损失 |
| C-6 | `services/map-service.ts:745`（`cloneSubtree`） | 只复制 `sourceNode.html_files` 里的顶层页 | **接受 + 记录**：archive 是"本节点历史"，不随克隆复制（与 `viz/` 不复制同策略，`:757-759` 有同款注释） |
| C-7 | `routes/pages.ts:7-8` | `VIZ_FILE_NAME_REGEX` 与 `ROOT_FILE_NAME_REGEX` 都是 `/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/`（**只允许一个点**） | **接受**：`stevenson-replace-sun.html.html` 归档前后**都打不开**（400）。**不放宽正则**（放宽会引入扩展名/多段路径攻击面），归档它的收益只是"从 `html_files` 里退场" |
| C-8 | `routes/pages.ts:110-115`（BATCH 端点） | `BATCH_FILE_REGEX = /^(?:viz\/)?[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/` | **C6 决定**：加 archive stat fallback（不改正则，只多做一次 `stat`），见 §4.1.3 |
| C-9 | `routes/pages.ts:67-74`（`viz/` legacy 路由） | 与 `archive/` 是**不同层级**的 subDir | **明确不误伤**：fallback **只在 `subDir === null` 时生效**，绝不出现 `nodes/{id}/viz/archive/...` 这种探测 |
| C-10 | `agents/path-guard.ts:53-63` | 写/删模式禁止 `nodes/_xxx`（**只针对 node id 段**，即 `segments[nodesIdx+1]`） | 说明：`nodes/{id}/_archive/x.html` 其实**不触发**这条禁令；但见 §4.2 的命名决策仍选 `archive/`（无下划线） |

---

## 2. 目标与不变量

### 2.1 归档后必须成立的不变量

| # | 不变量 | 由谁保证 | 验证用例 |
|---|---|---|---|
| **I1** | `findHtmlFiles(nodeDir)` **只返回顶层页面**；`archive/` 下的文件永不参与派生 | `findHtmlFiles` 非递归（现状）+ 归档实现**移动**而非复制 | T-U1 / T-U7 |
| **I2** | `findPrimaryHtmlFile()` 的结果**唯一且稳定**：归档操作结束后与归档前**恒等** | `archiveHtmlFile` 的写前判定 + 写后断言 | T-U2 / T-U3 |
| **I3** | 已分享的老 URL（`/api/pages/{u}/{n}/{old.html}`）在文件被归档后**仍 200**，内容为归档副本 | `servePage` fallback | T-R2 |
| **I4** | `node.json` 的 `html_files` 只列**顶层**页面（归档的条目被摘掉） | `archiveHtmlFile` 内 `writeNode` | T-U1 |
| **I5** | 一个节点**至少保留一个顶层页面**，除非调用方显式声明 `allowBindingChange` | `archiveHtmlFile` 的 `PrimaryPageArchiveError` | T-U3 / T-U4 |
| **I6** | 归档是**幂等**的：源文件不存在且 `archive/` 已有同名文件 ⇒ no-op，不报错、不改盘 | `archiveHtmlFile` 的存在性分支 | T-U5 |
| **I7** | `archive/` **不进入**导出 ZIP、**不进入**内容搜索索引、**不进入**历史预览的页面列表（前两条靠现状，第三条靠 C-1 修复） | `share-service` / `readFullMap` / C-1 | T-E1 / T-E2 / T-S1 / T-H1 |

### 2.2 数据版本决策：**不 bump `CURRENT_DATA_VERSION`**

理由（逐条可核对）：

1. `KnowledgeNodeSchema.html_files` 仍是 `z.array(z.string())`（bug md §2.1，`packages/shared/src/schemas/map.ts:117-132`，当前 `_version: 13`）——**形状与类型零变化**，只是**约定收窄**为"顶层页面清单"。
2. `archive/` 是节点目录下的**新子目录**，不是 `node.json` / `map.json` / `config.json` / `mastery.json` 的字段。版本化迁移体系（`docs/数据schema设计/数据格式 兼容升级方案.md:94-110`）管的是"文件里的字段"，不管磁盘布局。
3. 老版本代码读到"带 archive 目录 + 已摘干净的 html_files"的数据**完全正常**（顶层扫描看不到 archive，`html_files` 是合法数组）⇒ 天然向后兼容，不需要 migrator。
4. 登记位置：`docs/数据schema设计/数据格式 兼容升级方案.md:126` 的「**兼容扩展登记（不递增版本，不触发 migrator）**」表新增一行（该表已有 `profile.json`、`learning-plan.json` 等同类先例）。

**必须 bump 的例外（写进文档避免未来误判）**：一旦决定把归档元数据写进 `node.json`（例如 `archived_html_files?: string[]` 或 `primary_html_file?: string`），立刻触发 `CURRENT_DATA_VERSION + migrator + 版本化 schema 映射 + 升级测试` 四件套 ⇒ 属遗留文档 §5 / bug md §6.5 的"另立任务"，**本方案刻意不碰**。

`CURRENT_FORMAT_VERSION`（`services/share-migrators.ts`）同样**不 bump**：归档页不进 ZIP，包裹格式零变化。

---

## 3. 方案总览：A（归档机制）与 B（Page = Node）的关系

### 3.1 方案 A：`archive/` + 路由 fallback（本方案主体）

```
nodes/{id}/
  node.json              # html_files 只列顶层页
  {primary}.html         # 顶层：展示页（唯一）
  archive/               # 新增：退场的旧页面，URL 不变仍可访问
    {old-name}.html
  viz/                   # 不动（legacy）
```

动作 = **移动**（`fse.move`，同卷 rename）而不是删除，于是"保住已分享链接"与"`html_files` 回归一节点一页"**同时成立**。

### 3.2 方案 B：明文规定"新增页面 = 新建节点"（Page = Node 哲学）

把 `html_files` 的复数语义只保留给导入/合并的历史遗留。

### 3.3 推荐：A 必做，B 取"提示词默认建议"形态，**并存而非二选一**

| 维度 | A（归档机制） | B（新增页面 = 新建节点） |
|---|---|---|
| 解决的问题 | **存量**多页 + 已分享链接存活 | **增量**：从源头减少同节点多页 |
| 与现有代码的关系 | 纯增（新目录 + 新 helper + 路由 fallback） | **硬做会冲突**：`switch_display_page`（`map-tools.ts:693-698`、`guard.ts:464`）刚落地就是"允许同节点换展示页"；ZIP 导入保留原名（`share-service.ts:334-341`）、`merge_nodes` 的多页（遗留文档 §2）都与 B 的硬约束矛盾 |
| 数据格式成本 | 0（§2.2） | 硬做需要改工具契约 + 改提示词 + **全量录制失效**（遗留文档 §1） |
| 推荐落地形态 | P0/P1 全做（见 §9） | **只写进提示词/工具描述的"默认建议"**（`skills/html-authoring/definition.ts` 的 `### 更新已有页面` 段已在 §12.6 落地，可再加一句"要新增一页时优先考虑新建节点"），**不改 schema、不删参数** |

**三条理由**：

1. **A 是 B 的前置条件**：没有归档机制，B 想清理存量多页只能"删除" ⇒ 已分享链接 404（遗留文档 §4 明确点名了这个代价）。
2. **B 硬做会退化能力**：`combine_pages`（M3 刚落地）与 ZIP 导入天然产生多页；导入保真是 `html_files` 复数语义最后一条真实价值（bug md §2.7）。
3. **成本不对称**：A 不改任何已发布契约；B 硬做要动 `inputSchema` ⇒ 65 份录制里剩余的约 55 份旧 hash 会继续恶化（遗留文档 §1）。

---

## 4. 改动清单

### 4.1 页面路由：`packages/backend/src/routes/pages.ts`

#### 4.1.1 `servePage()`（`:14-61`）——加 archive fallback

**要点**：

1. **URL 形状不变**：仍只有 `GET /api/pages/:userId/:nodeId/:fileName`（`:76-83`）与 `.../viz/:fileName`（`:67-74`）。**不新增 `/archive/` 路由，也不把 `archive/` 写进任何正则** —— 这是老链接能继续用的前提，也是"不扩大攻击面"的前提（`archive/old.html` 带斜杠，本来就匹配不到 `:fileName`）。
2. `ROOT_FILE_NAME_REGEX`（`:8`）**只校验 URL 里的 basename**，`archive/` 只出现在服务端的 `relativePath` 里 ⇒ 现有对"文件名合法性"的限制**原样保留**（含 C-7 的双点限制）。
3. `subDir === "viz"` 时**不做 fallback**（C-9）。
4. fallback 路径必须**独立再跑一次 `validateSafePath(..., "read")`**，不能复用主路径的校验结果（`path-guard.ts:25-73`）。
5. 命中 fallback 时写一条可检索日志（`req.log.info`，与 `:48` 的 404 `warn` 形成对照），便于日后统计"还有谁在用老链接"。

**建议实现形状**（保持 `servePage` 单函数、单职责；也可抽成 `resolvePageFilePath()` 便于单测）：

```ts
// pages.ts —— 只示意形状，不是最终代码
const HTML_ARCHIVE_DIR = "archive";   // 与 services/map/html-files.ts 的常量同源（见 4.2）

async function resolveExistingPagePath(
  userId: string, nodeId: string, fileName: string, subDir: string | null,
): Promise<{ fullPath: string; source: "root" | "viz" | "archive" } | null> {
  const candidates: Array<{ rel: string; source: "root" | "viz" | "archive" }> = [];
  if (subDir) {
    candidates.push({ rel: path.join("nodes", nodeId, subDir, fileName), source: "viz" });
  } else {
    candidates.push({ rel: path.join("nodes", nodeId, fileName), source: "root" });
    // 老链接兜底：顶层没有才看 archive/（顺序即优先级：当前页永远 shadow 归档副本）
    candidates.push({ rel: path.join("nodes", nodeId, HTML_ARCHIVE_DIR, fileName), source: "archive" });
  }
  for (const c of candidates) {
    const guardResult = validateSafePath(config.dataDir, userId, c.rel, "read");
    if (!guardResult.safe) continue;
    const fullPath = path.join(config.dataDir, userId, c.rel);
    if (await fse.pathExists(fullPath)) return { fullPath, source: c.source };
  }
  return null;
}
```

`servePage` 里 `:39-50` 那段替换为调用它；`source === "archive"` 时加：

```ts
req.log.info({ userId, nodeId, fileName }, "pages: served legacy page from archive/");
```

响应头（`:55`，`no-cache, no-store, must-revalidate`）与 `:57-60` 的读失败 500 **保持不变**。

#### 4.1.2 为什么不顺手放宽 `ROOT_FILE_NAME_REGEX`（C-7）

用户可能期望"既然归档了，双后缀名 `stevenson-replace-sun.html.html` 也能打开了"。**不要这么做**：该正则与 `VIZ_FILE_NAME_REGEX` 是同一形状，是页面路由唯一的文件名白名单；放宽（允许多点 / 多段）会让 `fileName` 变成可控路径片段，与 `validateSafePath` 的 `..` 检查叠在一起形成新的边界面。结论：**归档不修复双后缀 bug**（那是 `plan/tmp/2026-07-03-html-filename-double-suffix-bug.md` 的独立议题），归档它的收益仅为"它从 `html_files` 退场"。

#### 4.1.3 `POST /api/pages/:userId/versions`（`:89-134`）——P2 可选

现状：`BATCH_FILE_REGEX`（`:10`）只允许顶层或 `viz/`，`pathExists` 失败即 `null`（`:122-125`）。已知后果（§1.3）：打开中的归档页 tab 版本号恒为 `null`，poller 的 `baseline.get(key) !== next` 不成立（`usePageVersionPoller.ts:100-106`）⇒ **不刷新、也不风暴**。

**建议**：不改变请求侧任何约定（前端 `parsePageFileUrl`（`hooks/pageFileUrl.ts:12-20`）无法区分"顶层 / 归档"），只在 `:122` 的 `pathExists` 失败后**多试一次** `nodes/{nodeId}/archive/{file}`，命中则返回它的 `mtimeMs-size`。收益：归档页 tab 恢复"被更新时自动刷新"。成本：一次额外 `stat`。**默认建议做（P2），但不阻塞 P0/P1**。

### 4.2 `services/map/html-files.ts` / `services/map/html-target.ts`

**决策 1：`findPrimaryHtmlFile` / `pickPrimaryHtmlFile` / `findHtmlFiles` 一律保持"只看顶层"，零改动。** 它们保持纯粹是 I1/I2 能成立的基础——归档的意义就是让归档文件**退出**这套规则。若让它们"感知 archive"，`{nodeId}.html` 优先与字母序兜底会重新把历史页拉回竞争，等于自毁方案。

**决策 2：新增一个极小的共享模块 `packages/backend/src/services/map/html-archive.ts`**（纯常量 + 纯 fs helper，无新依赖），供路由、数据层、迁移脚本、测试共用同一份约定：

```ts
/** 归档子目录名。**有意不用下划线前缀**（见 4.3 命名决策）。 */
export const HTML_ARCHIVE_DIR = "archive";

export function archiveDirOf(nodeDir: string): string;               // path.join(nodeDir, HTML_ARCHIVE_DIR)
export async function findArchivedHtmlFiles(nodeDir: string): Promise<string[]>;  // 非递归读 archive/，排序
export async function pathExistsInArchive(nodeDir: string, filename: string): Promise<boolean>;
/** 归档前预检：把 filename 移走之后，用户看到的页面会不会变？ */
export interface ArchivePlan {
  filename: string; isTopLevel: boolean; alreadyArchived: boolean;
  currentPrimary: string | null; nextPrimary: string | null; bindingChanges: boolean;
}
export function planArchive(files: readonly string[], nodeId: string, filename: string): ArchivePlan;
export class PrimaryPageArchiveError extends Error { /* {nodeId, filename, currentPrimary, nextPrimary} */ }
```

`planArchive` 复用 `pickPrimaryHtmlFile`（不复制规则）：`nextPrimary = pickPrimaryHtmlFile(files.filter(f => f !== filename), nodeId)`；`bindingChanges = currentPrimary !== nextPrimary`。

**决策 3：为什么新错误类而不是复用 `BindingChangeError`。** `BindingChangeError` 的文案是写侧口径（"写入「after」会把…" ，`html-target.ts:110-113`），且有测试锁在文案上（`html-target.test.ts:263-277` 断言 message 含 `allowBindingChange`）。归档是**移走**语义，需要给"下一步怎么做"的可执行建议（"先把另一页写成展示页，再归档它"）。复用会让文案误导，改成通用文案又会动既有测试 ⇒ 新类，字段沿用 `{before/after}` 精神但换名为 `currentPrimary/nextPrimary`。

**决策 4：为什么不用 `_archive/`。** `path-guard.ts:53-63` 的 `_` 前缀（写/删）禁令只针对 **node id 段**（`segments[nodesIdx + 1]`），所以 `nodes/{id}/_archive/x.html` 技术上不受限；但 `_` 在本工程已有明确语义——**系统级、工具不可写**（`_trash`、`_orphan`、`_inbox`；`tools/utils.ts:106` 还专门忽略 `_` 开头的 viz 文件）。归档页是**页面路由要主动服务**的用户历史内容，语义与 `_trash` 相反 ⇒ 用 `archive/`，并且**不提供 agent 工具写入它**（见 4.4）。

**`html-target.ts`：零改动。** `resolveHtmlWriteTarget` 走 `findHtmlFiles`（顶层），行为天然正确。但要加一条**防回归测试**（T-U7）：archive 里放着 `aaa-extra.html` 时，`currentPrimary` 仍只由顶层决定。

### 4.3 谁负责"移入 archive"：数据层 `MapService.archiveHtmlFile[s]()`

**落点**：`packages/backend/src/services/map-service.ts`，紧贴 `addHtmlFile`（`:408-416`）之后（同文件、同分层、同锁）。

```ts
export interface ArchivePageResult {
  nodeId: string;
  filename: string;            // 归档后的实际文件名（重名唯一化时可能与入参不同）
  archived: boolean;           // false = 幂等 no-op
  skipReason?: "already-archived" | "source-missing";
  htmlFiles: string[];         // 归档后的顶层页面清单
  primaryBefore: string | null;
  primaryAfter: string | null;
}

/** 把一个**顶层**页面移入 nodes/{id}/archive/ 并从 html_files 摘除（I1–I6）。
 *  - 默认拒绝归档"当前展示页"（抛 PrimaryPageArchiveError）；
 *  - 幂等：源不存在 + archive 已有同名 ⇒ no-op；
 *  - 写后断言 primaryAfter === primaryBefore，违反则把文件移回并抛错（fail-closed）。 */
async archiveHtmlFile(
  userId: string, nodeId: string, filename: string,
  opts: { allowBindingChange?: boolean } = {},
): Promise<ArchivePageResult>;

async archiveHtmlFiles(
  userId: string, nodeId: string, filenames: readonly string[],
  opts: { allowBindingChange?: boolean } = {},
): Promise<ArchivePageResult[]>;   // 同一把写锁内完成，任一失败则整批回滚
```

实现要点（按执行顺序）：

1. `withWriteLock(userId, ...)`（`:133`）——与 agent turn / 直编互斥。
2. `diskFiles = await findHtmlFiles(nodeDir)`（顶层，已排序）；`plan = planArchive(diskFiles, nodeId, filename)`；`archivedFiles = await findArchivedHtmlFiles(nodeDir)`。
3. `!plan.isTopLevel`（源不在顶层）：
   - 若 `archivedFiles.includes(filename)` ⇒ 返回 `{ archived: false, skipReason: "already-archived" }`（**幂等**，I6）；
   - 否则返回 `{ archived: false, skipReason: "source-missing" }`（不抛错；迁移脚本据此跳过，**待确认**：是否要 `strict: true` 抛错便于发现脏数据）。
4. `plan.bindingChanges && !opts.allowBindingChange` ⇒ `throw new PrimaryPageArchiveError(...)`，message 给出可执行路径："先把新的展示页写入顶层（`update_node` + `switch_display_page`），再归档 `{currentPrimary}`；或显式声明 `allowBindingChange`"。（**注意**：`bindingChanges` 同时覆盖"归档唯一页面 ⇒ `nextPrimary === null`"这条，于是 I5 与 I2 用同一个判定实现。）
5. `await fse.ensureDir(archiveDirOf(nodeDir))`；目标名唯一化：若 `archive/{filename}` 已存在，用 `{base}-{n}.html`（`n ≥ 2`，与 `map-merge.ts` 的 M4 同策略，`tools.test.ts:821-823` 有先例）；否则原名。
6. `await fse.move(path.join(nodeDir, filename), path.join(archiveDir, destName))`（同卷 rename，原子性最好）。
7. `node.html_files = node.html_files.filter((f) => f !== filename)` → `writeNode`（I4）。**只摘这一个条目**，不做磁盘重扫（`addHtmlFiles` 的注释 `:419-420` 已确立这个口径：重扫会把历史孤儿"升格"为页面）。
8. **写后断言**：`primaryAfter = pickPrimaryHtmlFile(await findHtmlFiles(nodeDir), nodeId)`；若 `primaryAfter !== plan.currentPrimary` ⇒ `fse.move` 回原位、抛错（fail-closed）。步骤 4 应当已经拦住它，这一步是防御"并发/未来改动引入的规则分歧"。
9. 若调用方传了 `allowBindingChange: true` 且确实改变了展示页 ⇒ `logWarn("map-service: 归档改变了展示页", { userId, nodeId, filename, before, after })`（可检索，符合日志规范）。

**谁调用它（本次）**：

| 调用方 | 触发 | 说明 |
|---|---|---|
| **存量迁移脚本**（§4.5） | 人工执行，先 dry-run | **本次唯一的生产调用方** |
| 未来 `combine_pages` 的"节点内多页合一"扩展 | 待拍板（遗留文档 §2/§3） | 一次调用完成"写整合页 + 归档旧页"，取代现在的"手工 SSH 删页" |
| 未来运维/管理入口 | 未做 | 前端目前没有页面管理 UI（TabBar 无文件选择器），不建议现在加 HTTP 路由 |

**谁不调用它（有意）**：

- `update_node` **不自动归档**被换下的展示页。原因：`switch_display_page: true` 是用户/模型"我要换页"的显式声明，换下的旧页留在顶层仍可访问、仍被内容搜索索引；自动归档会让"切回去"没有 UI 入口（体验倒退），且要改工具契约（`archive_replaced_page` 参数 ⇒ `inputSchema` 变 ⇒ 录制失效）。**列为 P2 待拍板**（§9 C8）。
- `merge_nodes` / ZIP 导入 / 摸底卷建页：它们**有意**新增页面（`allowBindingChange: true`），归档会在"导入的包"里造成数据丢失式的惊讶。**不动**。

### 4.4 是否需要新 agent 工具？——**不需要**（推荐）

| 选项 | 成本 | 收益 | 结论 |
|---|---|---|---|
| 新增 `archive_page` 工具 | 改 `inputSchema` ⇒ `computePromptHash`（`recorded-responses.json` 的 `prompt_hash`）失效 ⇒ 剩余约 55 份录制继续打真机（遗留文档 §1）；BASE 工具集 21 → 22 ⇒ 全部装配字节锁（`tool-order-snapshot` / `skill-assembly-order` / `canary` / `guided-learning-hash` / `html-authoring-slot` …）再 bake 一遍 | 用户说"把旧页面收起来 / 别删但要留着"时模型有能力 | **不做** |
| 工具描述 + `skills/html-authoring/definition.ts` 补一句 | 极小（但注意 `definition.test.ts:46` 的 `INSTRUCTIONS_CHARS` **精确字符数锁**必须同步，`definition.test.ts:73-88` 还要求同步 `plan/tmp/2026-09-18-m13-baseline.md`） | 模型知道"多出来的页面用户看不到"（§12.6 已落地一段，可再补"要新增页面优先新建节点"） | **P2，可做** |

理由总结：归档在本轮是**运维/数据整理动作**，不是对话动作。模型既没有归档意图的表达渠道（用户不会说"归档"，会说"删掉旧页面"），也没有归档的判据（哪个页面算"旧"需要用户拍板）。**先让机制可用，再决定要不要给模型一把钥匙。**

### 4.5 存量数据迁移脚本

**位置**：`packages/backend/src/scripts/archive-orphan-pages.ts`（沿用既有先例 `packages/backend/src/scripts/migrate-v2.ts:12-21` 的 `[dataDir] [--dry-run]` 口径）。

**调用方式（必须 v20.19.1）**：

```powershell
# 项目根 -> packages/backend 下执行（tsx 经 --import 解析，与 npm test 同路径）
cd D:\work_dir\knowledge_map\packages\backend
& $n20 --import tsx src/scripts/archive-orphan-pages.ts ./data --dry-run
& $n20 --import tsx src/scripts/archive-orphan-pages.ts ./data --apply --nodes general-learn-shortcut,math-cube-nets-threethree-demo
```

**参数**：

| 参数 | 语义 |
|---|---|
| `[dataDir]` | 数据根（默认 `./data`，与 `config.ts:16` 同口径；注意 backend 进程 cwd = `packages/backend/`） |
| `--dry-run` | **默认行为**（与 `migrate-v2.ts` 相反：本脚本把"什么都不做"当默认，安全优先），打印计划表 |
| `--apply` | 真正执行；**必须**同时给 `--nodes`（或 `--all`，但 `--all` 需要 `--i-know` 二次确认，见下） |
| `--nodes a,b,c` | 白名单：只处理这些节点 |
| `--all` | 全库候选（**不建议**；需额外 `--confirm-all`） |
| `--json` | 机器可读输出（便于归档证据/CI 断言） |
| `--unarchive`（可选，P2） | 反向操作：把 `archive/*.html` 移回顶层并重新 `addHtmlFiles` 登记（回滚手段，见 §8） |

**候选判定（幂等、确定性）**：

```
for each 用户目录（含 map.json 的目录）:
  for each nodes/{id}/（含 node.json）:
    顶层 = findHtmlFiles(nodeDir)                      # 已排序、非递归
    if 顶层.length <= 1: continue                      # 无需处理
    primary = pickPrimaryHtmlFile(顶层, id)            # {id}.html 优先，否则字母序[0]
    if 该节点在 --nodes 白名单外（或白名单为空且未给 --all）: continue
    if 该节点是"合并产物"（默认跳过，见下）: continue
    for f of 顶层 where f !== primary:
        planArchive(...) -> 打印 {url 行}
```

- **默认跳过合并节点**：判定依据 `nodes/_trash.json` 里出现过的 id（遗留文档 §3 的 4 个源节点名）+ 节点 label 与 `primary` 页 `<title>` 不一致这种启发式**都不够稳**。**推荐做法**：脚本**不自动判定**，而是把"合并产物"作为**显式拒绝清单**（`analogy-thinking`、`money-management`）硬编码在脚本里并附注释指向遗留文档 §3；`--all` 时也跳过它们，需要处理必须 `--nodes analogy-thinking` 显式点名 + 人工确认。理由：这两个节点的第二页是**内容页**（`transfer-thinking.html`、`financial-management.html`，遗留文档 §3 有字节/title 证据），归档 = 隐藏内容，属路线 A/B 拍板范围。
- **白名单是默认要求**：不给"扫到就动"的模式。这与遗留文档 §4 的"不批量删"原则一致（归档虽可逆，但会给用户造成"内容不见了"的错觉）。

**dry-run 输出形状（建议）**：

```
[DRY-RUN] user=default  候选节点 4 个，待归档文件 4 个（主页面一律不动）
  general-learn-shortcut        primary=general-learn-shortcut.html  archive: learn-shortcut.html
    老 URL 保持可用: /api/pages/default/general-learn-shortcut/learn-shortcut.html
  math-cube-nets-threethree-demo primary=math-cube-nets-threethree-demo.html  archive: math-cube-nets-33-demo.html
    老 URL 保持可用: /api/pages/default/math-cube-nets-threethree-demo/math-cube-nets-33-demo.html
  science-stevenson-replace-sun-intro primary=stevenson-replace-sun.html  archive: stevenson-replace-sun.html.html
    ⚠️ 该文件名含两个点，页面路由正则本就拒绝（400）—— 归档的收益只是 html_files 回归一页
  analogy-thinking              [SKIP] 合并产物，第二页是内容页（见 todo/2026-09-19-binding-drift-leftovers.md §3）
  money-management              [SKIP] 同上
[DRY-RUN] 未改动任何文件。
```

**幂等性**：第二次执行时，上一轮已归档的文件已不在顶层 ⇒ 候选为空（`顶层.length <= 1`）或 `plan.isTopLevel === false` ⇒ `skipReason: "already-archived"`，文件树与 `node.json` 逐字节不变（测试 T-M3 用目录 hash 断言）。

**注意：脚本必须走 `MapService`**（`new MapService(dataDir)`）而不是 `fse` 裸操作，这样 I4（`html_files` 摘除）与 I2/I5（不变量）复用同一实现，不会出现"脚本删了文件但 `node.json` 还引用它"的半成品状态（`history-routes.ts:243-280` 的 `checkHtmlFilesConsistency` 正是检测这种不一致的）。代价：脚本需要 `initUser`/`readFullMap` 的最小环境；`migrate-v2.ts` 的纯 fs 风格**不适用于本脚本**（这是一个刻意的偏离，需在脚本注释里写明）。

### 4.6 归档页在 UI / 搜索 / 历史预览里如何表现

| 面 | 归档后 | 是否要改 |
|---|---|---|
| 地图节点 📄 / 右键打开页面 / TabBar / 节点搜索 | 指向**顶层展示页**（`html_file` 不变） | 不改 |
| 聊天里滚走的旧链接 / 外部分享 URL / 浏览器收藏 | **仍 200**（fallback），响应头仍 `no-cache` | 不需要（这就是目的） |
| 物理 URL `/api/pages/u/n/archive/x.html` | **不存在**（带斜杠匹配不到 `:fileName`）。归档页只有一个入口：**它历史的名字** | 有意 |
| 内容搜索（正文） | 归档页**不再出条目**（`readFullMap` 的 `html_files` 来自磁盘顶层，`content-search-service.ts:139`）。**对被归档的节点**，错配（"搜到 A 页、打开 B 页"）随之消失 —— ⚠️ 但这**不等于修掉了那个 bug 类**（点击路径仍丢文件名、未被归档的多页节点仍会错配），见 §0 第 8 条更正 | 不改代码；文档说明"归档 = 不再可搜"这一取舍 |
| 历史预览 | **必须改**（C-1/C-2）：`history-routes.ts:154-162` 前缀匹配会把 `archive/old.html` 算成页面，`:168` 还会把它当 `html_file`（`git ls-tree -r --name-only` 输出按路径排序（`git-state-service.ts:264`），`archive/` 往往排在前面 ⇒ 历史预览会显示一个"当年根本不存在的展示页"） | **改**：① 只统计恰好 3 段路径 `nodes/{id}/{basename}`；② `html_file` 改用 `pickPrimaryHtmlFile(htmlFiles, nodeId)`（顺带修既有不一致）。两处都在 §9 的 C2 |
| ZIP 导出 / 导入 | 导出不含 `archive/`（`share-service.ts:132-157` 顶层 readdir）；导入的 ZIP 里若有 `nodes/{id}/archive/x.html`（4 段）被忽略（`:195`） | 不改；**加测试锁**（T-E1/T-E2） |
| 版本轮询 | 归档页 tab 版本恒 `null` ⇒ 不自动刷新、也不风暴 | P2 可选（§4.1.3） |
| 归档页内的站内绝对链接 | 页面里若有 `/api/pages/{user}/{oldNodeId}/...` 这类硬编码链接，节点改 id（`renameNodeId`，`:583-594`）时不会被重写 | 记录为已知限制（C-5）；改 id 后老链接本来全失效 |

### 4.7 归档目录与 `.git` 快照 / 历史回退的关系（顺带说明）

数据目录是 git 仓库（每 turn 前后自动提交）。`fse.move` 产生的"文件从顶层移到 `archive/`"会如实进入下一次快照 ⇒ **归档天然可回退**（`POST /api/history/:userId/revert-to`）。这是归档相对"直接删除"的第二个优势（第一个是链接存活），也应在脚本输出里提示用户"快照点在这里"。

---

## 5. 与「新增页面 = 新建节点」的关系（结论汇总）

- **并存，分工**：A（§4）管存量与链接；B 以"提示词默认建议"形态存在（`skills/html-authoring/definition.ts` 的 `### 更新已有页面` 段，§12.6 已落地；可再加一句"需要新的独立页面时优先 `create_node` 建新节点"）。
- **B 不做硬约束**，因为它与三处已发布语义冲突：`switch_display_page`（`map-tools.ts:693-698`）、ZIP 导入保真（`share-service.ts:334-341`）、`merge_nodes`/`combine_pages` 的多页产物。
- **B 的硬约束如果一定要做**，应作为 §6.5"绑定显式化"任务的一部分（`primary_html_file` 字段 + migrator），而不是本方案的一部分；那时 `html_files` 的复数语义可以由"归档 + 显式绑定"共同承接。

---

## 6. 测试用例清单（可直接落地）

命名遵守项目规范：`BUG:` 前缀只用于"先写失败用例复现 bug"的 TDD 阶段；本方案是**新功能**，用例名直接写期望行为。归档方案的 P0 项（C1/C2）不修任何现存 bug（除了 C-2 那个既有不一致），因此不需要 `BUG:` 前缀。

### 6.1 单元 / 集成（mock）

#### T-U｜数据层归档不变量 —— **新文件 `packages/backend/src/services/map/html-archive.test.ts`**
（沿用 `services/map-service-html-binding.test.ts:17-51` 的 fixture 风格：`TEST_DIR` + `removeDirWithRetry` + `seedNode`）

| # | `it(...)` | 断言要点 |
|---|---|---|
| T-U1 | `it("归档非主页面 → 文件移入 archive/，html_files 只剩顶层页面")` | `fse.pathExists(nodeDir/archive/x.html) === true`；`fse.pathExists(nodeDir/x.html) === false`；`readNode().html_files` 不含 `x.html`；`findHtmlFiles(nodeDir)` 不含 `x.html` |
| T-U2 | `it("归档非主页面不改变 findPrimaryHtmlFile 结果（写前/写后恒等）")` | `pickPrimaryHtmlFile` 前后同名；结果等于 `general-learn-decompose.html`（上层：`learn-decompose.html` 被归档） |
| T-U3 | `it("归档当前展示页 → 抛 PrimaryPageArchiveError，文件与 node.json 都不动")` | `assert.rejects(..., err => err instanceof PrimaryPageArchiveError)`；`archive/x.html` 不存在；顶层文件仍在；`html_files` 深度相等 |
| T-U4 | `it("allowBindingChange: true 且归档唯一页面 → 允许，nextPrimary 为 null 并 logWarn")` | 归档成功；`findPrimaryHtmlFile() === null`；`readFullMap().nodes[id].has_html === false`（明确记录"节点变成无页面"这一后果） |
| T-U5 | `it("幂等：源不在顶层且 archive/ 已有同名 → archived:false / skipReason=already-archived，磁盘零变化")` | 返回值断言；归档前后两棵目录的**递归文件清单 + mtime** 相同（**二次执行目录 hash 不变**） |
| T-U6 | `it("archive/ 已有同名文件而顶层又出现同名 → 唯一化 {base}-2.html，两份内容都在")` | `findArchivedHtmlFiles()` 同时含原名与 `x-2.html`；两份内容各自可读且不相同 |
| T-U7 | `it("archive/ 里的文件不参与写入目标推导（防回归）")` | 顶层只有 `zh.html`、`archive/` 放 `aaa.html` 时：`resolveHtmlWriteTarget({nodeDir, nodeId}).currentPrimary === "zh.html"`；写 `aaa.html` **不抛** `BindingChangeError`（因为归档副本不算顶层竞争） |
| T-U8 | `it("归档后新增顶层页面：不变量只与顶层比较")` | 归档 `old.html` 后 `addHtmlFile(..., "aaa-new.html")` 若会成为新主页面则抛 `BindingChangeError`（说明 archive 未被误当"当前主页面"而误放行） |

#### T-R｜页面路由 —— **扩展 `packages/backend/src/routes/pages.test.ts`**（已在 smoke manifest `scripts/smoke.manifest.json:120`）

| # | `it(...)` | 断言要点 |
|---|---|---|
| T-R1 | `it("顶层与 archive/ 同名时优先服务顶层（归档副本被 shadow）")` | 两份内容不同，`res.body` 等于**顶层**内容 |
| T-R2 | `it("顶层缺失、archive/ 存在同名 → 200 且返回归档内容（老链接不 404）")` | `statusCode === 200`；`content-type` 匹配 `/text\/html/`；body 含归档内容里的标记串 |
| T-R3 | `it("顶层与 archive/ 都不存在 → 仍 404")` | `404`（回归 `pages.test.ts:80-87` 的既有行为） |
| T-R4 | `it("viz 路由不回落到 archive/")` | 只在 `nodes/{id}/archive/demo.html` 放文件，请求 `.../viz/demo.html` ⇒ `404` |
| T-R5 | `it("归档页响应头仍是 no-cache, no-store, must-revalidate")` | 同 `pages.test.ts:129-141` 的断言，走 T-R2 的路径 |
| T-R6 | `it("双点文件名在顶层与 archive/ 都不被服务（400）")` | 两侧都放 `stevenson-replace-sun.html.html` ⇒ `400`（锁定 C-7 的取舍） |
| T-R7 | `it("归档页读取命中时写入 info 日志（可检索）")` | 用 `Fastify({ logger: { stream } })` 捕获流，断言出现 `served legacy page from archive` |

#### T-S｜搜索 —— **扩展 `packages/backend/src/services/content-search-service.test.ts`**（已在 manifest `:138`；`routes/search-routes.test.ts` 在 `:124`）

| # | `it(...)` | 断言要点 |
|---|---|---|
| T-S1 | `it("归档页不出现在内容搜索条目里（archive 不参与索引）")` | 节点顶层 `main.html` + `archive/extra.html`（含唯一关键词）⇒ 搜该关键词**0 条**；搜主页面关键词 1 条且 `htmlFile === "main.html"` |
| T-S2 | `it("归档后同一关键词只剩主页面一条，不再出现'搜到 A 页打开 B 页'的错配")` | 归档前 2 条（沿用 `search-routes.test.ts:125-150` 的 fixture），归档后 1 条且 `htmlFile` = 主页面 |

#### T-E｜导出 / 导入 —— **扩展 `packages/backend/src/services/share-service.test.ts`**（已在 manifest `:177`）

| # | `it(...)` | 断言要点 |
|---|---|---|
| T-E1 | `it("导出不包含 nodes/{id}/archive/ 下的文件（与 viz/ 同策略）")` | `pkg.nodes.get(id)!.htmlFiles.get("archived.html") === undefined`；顶层页仍存在（对照 `share-service.test.ts:143-150` 的 viz 断言） |
| T-E2 | `it("导入 ZIP 里 nodes/{id}/archive/x.html 条目被忽略（parsePackage 只认 3 段路径）")` | 造一个含 4 段路径条目的 ZIP ⇒ 导入后 `archive/` 不存在、`html_files` 只有顶层页 |

#### T-H｜历史预览 —— **新文件 `packages/backend/src/routes/history-routes-preview.test.ts`**

**为什么必须新开文件**：现有 `routes/history-routes.test.ts` 的 `buildServer()`（`:18-132`）**复制了一份 preview handler**（`:77-130`）在测它自己，**真实** `history-routes.ts` 的 preview 分支没有任何直接覆盖（全仓库只有 `app.ts:114` 注册它）。改 `history-routes.ts:152-170` 不会被现有测试发现 ⇒ 必须补一个注册**真实路由**的测试。

**测试前置（待确认项 A-3）**：`history-routes.ts:11` 是**模块级** `new GitStateService(config.dataDir)`，`config.dataDir` 由 `process.env.DATA_DIR` 在 `config.ts:16` 于模块加载时决定 ⇒ 测试必须在 `await import("../routes/history-routes.js")` **之前**设好 `config.dataDir`（或 `process.env.DATA_DIR`）；否则需要把 `:11` 重构成"在 `historyRoutes(app)` 内惰性创建"。推荐后者（一行改动 + 可测试性提升），并记入 C2。

| # | `it(...)` | 断言要点 |
|---|---|---|
| T-H1 | `it("历史预览的 html_files 只含顶层页面（archive/ 下的文件不计入）")` | 在 commit 里写 `nodes/x/x.html` + `nodes/x/archive/old.html` ⇒ preview 的 `nodes.x.html_files` 深度等于 `["x.html"]` |
| T-H2 | `it("历史预览的 html_file 走 pickPrimaryHtmlFile（规范名优先，而非字母序第一个）")` | commit 里放 `nodes/x/aaa-first.html` + `nodes/x/x.html` ⇒ `html_file === "x.html"`（现状会返回 `aaa-first.html`） |

#### T-M｜迁移脚本 —— **新文件 `packages/backend/src/services/map/html-archive-migration.test.ts`**
（把"选谁归档"抽成纯 planner `planArchiveMigration(dataDir, opts)` 供脚本调用，测试只测 planner + 一次端到端 apply，避免测试里 spawn 子进程）

| # | `it(...)` | 断言要点 |
|---|---|---|
| T-M1 | `it("dry-run 只输出计划，不移动文件、不改 node.json")` | 遍历 fixture 目录前后文件清单与 `node.json` 内容逐字节相同；plan 里列出待归档文件 + 老 URL 字符串 |
| T-M2 | `it("apply 只归档非主页面（主页面一律不动）")` | 对 3 页 fixture：`archive/` 含 2 个、顶层保留 `pickPrimaryHtmlFile` 那一个 |
| T-M3 | `it("幂等：连续 apply 两次，第二次候选为空且目录内容 hash 不变")` | 第二次 plan 长度 0；两次后目录递归 hash 相等 |
| T-M4 | `it("默认跳过合并节点（analogy-thinking / money-management）")` | 即使 `--all`，这两个节点也不在 plan 里；`--nodes analogy-thinking` 显式点名时进入 plan 并带 WARN 标记 |
| T-M5 | `it("白名单外节点一律不动（未给 --nodes/--all 时 plan 为空）")` | `planArchiveMigration(dataDir, {})` 返回空 + 提示"需要 --nodes 或 --all" |
| T-M6 | `it("双点文件名节点的 dry-run 输出带'路由本就拒绝'的警告")` | plan 条目的 `warnings` 含该提示（对应 C-7） |

#### T-V｜版本端点（P2，扩展 `routes/pages-versions.test.ts`，已在 manifest）

| # | `it(...)` | 断言要点 |
|---|---|---|
| T-V1 | `it("顶层缺失、archive/ 存在 → 返回 archive 文件的 mtime-size")` | `versions[key]` 匹配 `/^\d+-\d+$/` |
| T-V2 | `it("顶层与 archive/ 都缺失 → null，整批仍 200")` | `versions[key] === null`；`statusCode === 200`（回归 `pages.ts:88` 的"单条失败不失败整批"） |

#### T-G｜Agent 侧回归（**不新增功能**，只锁"不自动归档"这一决定）

| # | 文件 + `it(...)` | 断言要点 |
|---|---|---|
| T-G1 | `packages/backend/src/agents/tools.test.ts`：`it("update_node 显式新增页面后，旧页面仍在顶层（本轮不做自动归档的回归锁）")` | 复刻 `tools.test.ts:761-790` 场景（`switch_display_page: true` + `aaa-extra`）后，`fse.pathExists(nodeDir/reading-intro.html) === true` 且 `archive/` 目录不存在 |

#### 需要同步的既有测试（**必须核对，否则会红**）

| 文件 | 为什么 |
|---|---|
| `routes/pages.test.ts:80-87`（404 for missing root page） | fallback 加入后仍须 404（T-R3 覆盖） |
| `routes/history-routes.test.ts:107-115` | 它复制了旧检测逻辑；改真实路由后该副本不会红，但**应一并同步**以免留下错误的参考实现（否则下一个人会照抄） |
| `services/share-service.test.ts:143-150` | 已有 viz 不导出断言，新增 archive 断言并列 |
| `agents/tools.test.ts:600/660-685/710-790` | 绑定不变量全套（`switch_display_page` 语义不变） |
| `services/map-service-html-binding.test.ts:40-125` | `addHtmlFiles` 不变量不受 archive 影响（T-U7/T-U8 与它交叉） |
| `services/map/html-target.test.ts:206-261` | 矩阵不变；增补 T-U7 用例 |
| `test-cases/36-multi-html-preserve/36-multi-html-preserve.test.ts:29-46` | 断言"两个文件都在顶层"，**归档不自动触发** ⇒ 应保持绿。若将来做自动归档（C8），此用例必须显式标注"该 mock 未传 switch_display_page"，否则会变成假绿 |

### 6.2 需要真实 LLM 的用例：**本方案不新增**（附条件）

**结论：归档方案本身不改任何 agent 行为**（不加工具、不改工具描述、不改 system prompt、不改 guard），因此按项目规范**不需要**新增 `src/test-real/` 用例。`switch_display_page` 的既有真机覆盖是 `src/test-real/93-update-node-binding-preserve-real.test.ts`（断言"不新增页面文件 + `findPrimaryHtmlFile` 不变 + 正文确实变了"），它**与归档方案不冲突**，保持不动即可。

**唯一需要真机的条件性用例（仅当产品决定给 agent 归档能力时，P2）**：

- 位置：`packages/backend/src/test-real/95-archive-page-intent-real.test.ts`（新文件），用例目录 `packages/backend/src/test-cases/95-archive-page-intent/case.json`（`mode: "real"`）。
- 场景：种子节点有 `reading-intro.html`（非规范名，展示页）+ `zzz-extra.html`；用户说"把那个旧页面收起来，别再让它出现在页面上"。
- 断言（模糊、不锁工具序列）：
  1. **不变量**：`findPrimaryHtmlFile()` 仍为 `reading-intro.html`；
  2. **不变量**：`reading-intro.html` 与 `zzz-extra.html` 中至少一个仍在顶层（**不许把节点清空**）；
  3. **不误删**：`readFullMap().nodes["chinese-reading"]` 仍存在（没有 `delete_node`/`moveToTrash` 的副作用，可查 `nodes/_trash.json` 无该 id）；
  4. 走 trace（`readTraceLog`）取全量工具名，断言**未出现** `delete_node`（比断言"出现 archive_page"更抗方差，符合 `93-*.test.ts:47-60` 的写法）。
- 录制：新增即需 `npm run test:real:record` 生成 `recorded-responses.json`（**且**要接受"又一份 hash 失效"的代价，见遗留文档 §1）。

### 6.3 e2e / 打包态：**不需要跑**（明确判定，不是遗漏）

| 判定项 | 结论 | 依据 |
|---|---|---|
| 是否改了"打包相关文件清单" | **否**（只改 `routes/pages.ts`、`routes/history-routes.ts`、`services/map/*.ts`、新增脚本；不碰 `build-bundle.ts` / `electron-builder.yml` / `main.ts` / `backend-process.ts` / `auto-updater.ts` / `server-main.ts` / 根 `package.json`） | CLAUDE.md「打包相关文件清单」 |
| `scripts/packaged-e2e/run.mjs` 是否覆盖页面服务 | **不覆盖**：`basic.spec.mjs:14-39` 只到"SVG 渲染 / 设置 / 历史面板"，`nodes.spec.mjs:60-186` 覆盖删节点 / 导出 / 导入，`skill.spec.mjs` 覆盖 skill 卡片；**没有任何一步打开节点页面 iframe** | 已读三个 spec |
| 因此 | **不发版前不必跑 `node scripts/test.mjs release` / `scripts/packaged-e2e/run.mjs`**；`node scripts/test.mjs pre-commit` 足够 | 同上 |
| 可选增强（P2） | 在 `nodes.spec.mjs` 加一步"打开节点页面 → 断言 iframe 请求 200"，把归档 fallback 纳入打包态回归圈 | 需 `build_exe.bat` 产出 `dist-electron/win-unpacked` |

### 6.4 用例落盘时的 Smoke 分流

- **已在 Smoke 圈**（改动即进快圈）：`src/routes/pages.test.ts`（`smoke.manifest.json:120`）、`src/routes/search-routes.test.ts`（`:124`）、`src/services/content-search-service.test.ts`（`:138`）、`src/services/share-service.test.ts`（`:177`）。
- **默认落 Smoke Slow**（`scripts/backend/scripts/run-tests.ts:97-102` 的 `mock` 作用域会通过 `dirs: ["src", ...]` + `maxDepth: 2` 发现 `src/services/map/*.test.ts`、`src/services/*.test.ts`、`src/scripts/*.test.ts`）：`html-archive.test.ts`、`html-archive-migration.test.ts`、`history-routes-preview.test.ts`。**建议把前两个加进 `scripts/smoke.manifest.json` 的 `backend` 数组**（它们是纯 fs fixture、快），`history-routes-preview.test.ts` 涉及 git 操作，留在 Slow 圈。
- ⚠️ `run-tests.ts:147-169` 的 `validateManifest` 会**校验 manifest 里每个路径都能被发现**：新增条目必须与文件真实路径逐字一致（含 `src/services/map/` 目录），否则 `pre-commit` 直接抛错（这是好事，防错拼）。

---

## 7. 验证命令

### 7.1 本地（Windows，**必须 v20.19.1**）

```powershell
$n20 = "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe"
& $n20 --version                      # 必须打印 v20.19.1，否则先停下

# 单文件快跑（开发时）
cd D:\work_dir\knowledge_map\packages\backend
& $n20 --import tsx --test src/services/map/html-archive.test.ts
& $n20 --import tsx --test src/routes/pages.test.ts
& $n20 --import tsx --test src/services/map/html-archive-migration.test.ts

# 项目根
cd D:\work_dir\knowledge_map
& $n20 scripts/test.mjs smoke           # 快速圈（含 pages.test.ts）
& $n20 scripts/test.mjs pre-commit      # 提交前全量 mock（含新增 Slow 圈用例）
& $n20 scripts/test.mjs backend:slow    # 只跑 Smoke Slow（新增用例先在这里验证）
```

编译（改了 backend 源码后，按依赖顺序）：

```powershell
& $n20 "$env:LOCALAPPDATA\nvm\v20.19.1\npm.cmd" run build -w @knowledge-world/shared
& $n20 "$env:LOCALAPPDATA\nvm\v20.19.1\npm.cmd" run build -w @knowledge-world/backend
```

> 纯文档改动（只有 `.md`）按仓库规范**不需要**跑 smoke，也不带 `[测试:...]` 标签。

### 7.2 DEV 环境

```bash
# 项目根
bash scripts/restart.sh
curl -s http://localhost:3001/api/health
# 期望：{"status":"ok",...}

# DEV 数据盘（backend cwd = packages/backend/data）
# 1) 先看候选（dry-run，默认就是 dry-run）
cd packages/backend
& "$LOCALAPPDATA/nvm/v20.19.1/node.exe" --import tsx src/scripts/archive-orphan-pages.ts ./data --dry-run

# 2) 逐节点执行（先挑一个非内容页的）
& "$LOCALAPPDATA/nvm/v20.19.1/node.exe" --import tsx src/scripts/archive-orphan-pages.ts ./data --apply --nodes general-learn-shortcut

# 3) 活体核对：顶层仍只有一个页面、老 URL 仍 200
curl -s http://localhost:3001/api/map/default | python3 -c "import sys,json;n=json.load(sys.stdin)['nodes']['general-learn-shortcut'];print(n['html_file'], n['html_files'], n['has_html'])"
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3001/api/pages/default/general-learn-shortcut/learn-shortcut.html
# 期望：200

# 4) 后端日志确认没有异常（注意 start.sh 与 start.bat 日志位置不同）
tail -n 50 data/logs/backend.log
```

### 7.3 线上（**只读**核对，命令已按 bug md §8 的口径写）

```bash
# 1) 盘点：当前哪些节点是多页（改动前基线）
curl -s http://180.76.60.240:5173/api/map/default \
  | python3 -c "import sys,json;ns=json.load(sys.stdin)['nodes'];print(*[(k,v['html_files']) for k,v in ns.items() if len(v.get('html_files',[]))>1], sep='\n')"

# 2) 老链接当前状态（归档前记录基线；归档后应保持同一个码）
for u in general-learn-shortcut/learn-shortcut math-cube-nets-threethree-demo/math-cube-nets-33-demo; do
  curl -s -o /dev/null -w "$u -> %{http_code}\n" "http://180.76.60.240:5173/api/pages/default/$u.html"
done

# 3) 数据盘快照边界（只读 git log）
ssh root@180.76.60.240 "cd /root/project/knowledge_map/data/default && git log --oneline -5 && git status --porcelain | head"
```

**线上执行（非只读）前的硬前置**：① 用户对"哪些节点、哪些文件"逐条确认；② 先打 tag 快照（`git -C data/default tag pre-archive-<node>-<yyyymmdd>`），口径与 bug md §12.8 的 `pre-fix-orphan-learn-decompose-20260919` 一致；③ 先 dry-run 并把输出贴给用户看。

---

## 8. 风险与回滚

### 8.1 风险与缓解

| # | 风险 | 影响 | 缓解 |
|---|---|---|---|
| R1 | 归档了**当前展示页**，用户打开节点看到的是另一页（或空） | 高（用户可见） | 默认**拒绝**（`PrimaryPageArchiveError`）+ 写后断言 + 需显式 `allowBindingChange`；`logWarn` 留痕（T-U3/T-U4） |
| R2 | 归档页**不再是**"活内容"：搜索不到、不进导出、不在历史预览 | 中（能力回收） | 文档显式声明取舍（§4.6）；"要重新启用"= 把文件移回顶层（`--unarchive` 或手工），见 8.2 |
| R3 | 历史预览把归档页当页面显示（**修复前**必然发生） | 中 | C-1/C-2 必须先于任何数据归档上线（§9 顺序：代码先、数据后） |
| R4 | 归档后 `node.json` 与磁盘不一致（历史遗留的引用） | 中 | 脚本走 `MapService`，由 `archiveHtmlFile` 统一摘条目；上线后用 `history-routes.ts:243-280` 的 `checkHtmlFilesConsistency` 口径自查 |
| R5 | 迁移脚本误归档合并节点的**内容页** | 高（隐藏内容） | 默认跳过 + 硬编码拒绝清单 + 必须 `--nodes` 显式点名（T-M4/T-M5） |
| R6 | `archive/` 里的文件被某处递归扫描重新"发现" | 中（回归到多页） | `findHtmlFiles` 保持非递归；T-U7 防回归；C-1 修复 + T-H1 |
| R7 | 归档页内硬编码的站内绝对 URL 在 `renameNodeId` 后失效（C-5） | 低 | 记录为已知限制；改 id 后老链接本来全失效 |
| R8 | 归档页 tab 不再自动刷新（§4.1.3） | 低 | P2 给 versions 端点加 archive fallback（T-V1/T-V2） |
| R9 | 未来有人"顺手"给 `pickPrimaryHtmlFile` 加 archive 感知 | 高（方案自毁） | 在 `html-files.ts` 头部注释写明"archive 有意不参与"；T-U7/T-U8 锁行为 |
| R10 | 与在跑的其它任务冲突（M13 录制重录、§13.7 拍板） | 中 | 本方案**不碰** `inputSchema`、不碰 `BASE_SYSTEM_PROMPT`、不碰 `skills/**`（除可选的 P2 一句话，且必须同步 `definition.test.ts:46` 的字符锁与 `plan/tmp/2026-09-18-m13-baseline.md`） |
| R11 | 脚本在 DEV 与线上跑出不同结果（数据盘内容不同） | 低 | 先 DEV dry-run，再线上 dry-run，两份输出都留档；不接受"DEV 绿了就上线上" |
| R12 | `--json` 输出被当成证据但对不上盘 | 低 | `--json` 里带每个文件的 `sizeBefore` + 归档目标名；dry-run 与 apply 的 plan 用同一函数产出（同一份代码） |

### 8.2 回滚

**代码侧**（每个 commit 独立可 revert，见 §9）：

```bash
git revert <C1>   # 路由 fallback —— 回滚后老链接重新 404，展示页不受影响
git revert <C2>   # 历史预览修复 —— 独立，无数据影响
git revert <C3>   # archiveHtmlFile[s] —— 独立，无调用方时是死代码
git revert <C4>   # 迁移脚本 —— 独立
git revert <C6>   # versions fallback —— 独立
```

**数据侧**（三种粒度，从轻到重）：

1. **单文件回滚**：`mv nodes/{id}/archive/x.html nodes/{id}/x.html`，然后重新登记 `html_files`（`addHtmlFiles(..., { allowBindingChange: true })` 或走 `--unarchive`）；归档前后 `findPrimaryHtmlFile` 恒等（I2），所以**显示页不需要修**。
2. **快照回退**：数据盘是 git 仓库 ⇒ `git -C data/default revert <archive-commit>` 或走应用的 `POST /api/history/:userId/revert-to`（bug md §12.8 的同款操作）。
3. **整盘恢复**：`tar` 备份恢复（线上口径同 bug md §12.8 的 `/root/backups/kw-orphan-fix-20260919-113712.tgz`）。

**顺序建议**：**先回数据、再回代码**。反过来的话，`archive/` 里的文件在代码回滚后仍被 fallback 服务缺失（路由已无 fallback）⇒ 老链接 404，虽然展示页不受影响，但会给用户"链接突然坏了"的观感。

**数据侧不需要回滚的项**：`CURRENT_DATA_VERSION` 未变（§2.2）⇒ 无 migrator 回滚问题；`share` 格式未变 ⇒ 无 ZIP 兼容问题。

---

## 9. 工作量估算与优先级（拆成可独立提交的小步）

> 顺序原则（**重要**）：**代码先行、数据后动**。C1/C2 上线后，即使一个文件都还没归档，系统行为与现在完全一致（fallback 只在"顶层缺失"时生效；历史预览修复只改多页节点的显示口径）——这保证了"代码与数据可分开验证、分开回滚"。

| # | commit 信息（建议） | 内容 | 优先级 | 估算 | 依赖 |
|---|---|---|---|---|---|
| **C1** | `feat(pages): 顶层缺失时回落到 nodes/{id}/archive/（老链接不 404）` | `routes/pages.ts` 的 `servePage` + `resolveExistingPagePath`；`services/map/html-archive.ts` 的目录常量；T-R1..T-R7 | **P0** | 0.5 d | — |
| **C2** | `fix(history): 历史预览只统计顶层页面，并用 pickPrimaryHtmlFile 派生 html_file` | `routes/history-routes.ts:152-170`（3 段路径约束 + 派生规则）；`:11` 的 `GitStateService` 改惰性（可测试性）；新文件 `history-routes-preview.test.ts`（T-H1/T-H2）；同步 `history-routes.test.ts` 里的复制实现 | **P0** | 0.5 d | 可与 C1 并行 |
| **C3** | `feat(map): MapService.archiveHtmlFiles —— 归档非主页面并摘除 html_files 登记` | `archiveHtmlFile[s]` + `PrimaryPageArchiveError` + `planArchive`；T-U1..T-U8；`smoke.manifest.json` 加入 `html-archive.test.ts` | **P1** | 0.5–1 d | C1（共用 `html-archive.ts`） |
| **C4** | `feat(scripts): archive-orphan-pages 迁移脚本（dry-run 默认 / --apply 需 --nodes）` | `src/scripts/archive-orphan-pages.ts` + `planArchiveMigration`；T-M1..T-M6；`smoke.manifest.json` 加入迁移 planner 用例 | **P1** | 0.5 d | C3 |
| **C5** | `chore(data): 存量多页节点归档（白名单 4 个，合并节点除外）` | **数据操作，非代码**：DEV dry-run → 线上 dry-run → 用户确认 → tag 快照 → apply → 只读核对（§7.2/§7.3）；结论写入本文档与遗留文档 §4/§6 的状态位 | **P1** | 0.5 d（含核对与沟通） | C4 + 用户确认 |
| **C6** | `feat(pages): versions 批量端点支持 archive fallback` | `routes/pages.ts:110-127`；T-V1/T-V2 | **P2** | 0.25 d | C1 |
| **C7** | `docs(schema): 登记 archive/ 磁盘布局约定（不递增版本）` | `docs/数据schema设计/数据格式 兼容升级方案.md:126` 表加一行；`docs/数据schema设计/数据模型与Schema.md:199/640-641` 补"`html_files` = 顶层页面；历史页在 `archive/`" | **P2** | 0.25 d | C1 |
| **C8** | `feat(tools): combine_pages 扩展「节点内多页合一」（写整合页 + 归档旧页）` **或** `feat(tools): archive_page` | **待拍板**（遗留文档 §2/§3）：会改 `inputSchema` ⇒ 全部装配字节锁 + `prompt_hash` 再变一次；若做，必须连同 `plan/tmp/2026-09-18-m13-baseline.md` 与 65 份录制的账目一起处理 | **P2（待拍板）** | 1–1.5 d + 录制成本 | C3 + 用户拍板 |
| **C9** | `docs(skill): html-authoring 补「新增独立页面优先新建节点」（同步字符锁）` | `skills/html-authoring/definition.ts` + `definition.test.ts:46` 的 `INSTRUCTIONS_CHARS` + `plan/tmp/2026-09-18-m13-baseline.md` | **P2** | 0.25 d | 无 |
| **C10** | `test(packaged-e2e): nodes.spec.mjs 增加「打开节点页面 iframe 200」一步` | 可选增强（§6.3） | **P2** | 0.25 d | 无 |

**最小可用组合（建议先做这批）**：C1 + C2 + C3 + C4（约 2–2.5 d），做完即可在 DEV 上完整走一遍 dry-run → apply → 老链接 200 → 历史预览正确；是否存在 C5 的数据改动由用户拍板。

**不建议现在做的**：C6/C8/C9/C10（都是"锦上添花"，且 C8 会触发一次全量录制失效，应与遗留文档 §1 的重录任务合并排期）。

---

## 附录 A：待确认清单（不要凭猜测实施）

| # | 待确认 | 影响 | 我的建议 |
|---|---|---|---|
| **A-1** | 是否允许归档"当前展示页"（`allowBindingChange: true` 的语义边界） | I2/I5 的实现与拒绝文案 | 默认拒绝；显式允许时 `logWarn`；**归档后顶层为空**这一最坏情况也归入需显式声明 |
| **A-2** | 存量 4 个候选（`general-learn-shortcut` / `math-cube-nets-threethree-demo` / `science-stevenson-replace-sun-intro` / 无）是**归档**还是**删除**还是**不动** | 用户数据 | 归档（可逆、保链接）；`stevenson-replace-sun.html.html` 归档无 URL 收益，可只做"退场" |
| **A-3** | `history-routes.ts:11` 的模块级 `GitStateService` 是否重构为惰性 | C2 的可测试性 | 重构（一行改动），否则新测试必须靠 `process.env.DATA_DIR` + 动态 import 的脆弱姿势 |
| **A-4** | 归档目录名 `archive/` vs `_archive/` | 约定 | `archive/`（§4.2 决策 4） |
| **A-5** | 是否给 versions 端点加 archive fallback（C6） | 归档页 tab 是否恢复自动刷新 | 做（成本极低） |
| **A-6** | 是否给 agent 暴露归档能力（C8） | 触发录制重录；影响"用户在对话里说'把旧页面收起来'"的体验 | 本轮不做；与遗留文档 §1 的重录任务合并评估 |
| **A-7** | 内容搜索是否需要保留归档页的"历史"条目（带标记） | 搜索体验 vs 复杂度 | 不做；"不再索引"只让**被归档节点**的错配消失（不是修掉 bug 类，见 §0 第 8 条） |
| **A-8** | 迁移脚本是否提供 `--unarchive` | 回滚便利性 | 做（P2），并把 §8.2 的手工步骤写成脚本 |
| **A-9** | 归档是否应该进 ZIP 导出（当前**不进**） | 跨实例"完整性" vs 包裹格式成本（要改 `CURRENT_FORMAT_VERSION` + `parsePackage` 的 3 段约束） | 不进；导出语义应表达"当前地图"，不表达"历史快照" |
| **A-10** | `agent-flow.ts:1598-1599` 的第二套"找主页面"逻辑是否改用 `pickPrimaryHtmlFile` | 一致性 | 本轮只加注释；改逻辑属独立小重构（P2） |

## 附录 B：本文档的事实来源（可复核）

| 关注点 | 位置（已实读） |
|---|---|
| 派生规则唯一事实来源 | `packages/backend/src/services/map/html-files.ts:10-50` |
| 写侧推导 + 回执文案 + `BindingChangeError` | `packages/backend/src/services/map/html-target.ts:23-117` |
| 读时覆盖 `html_files` / `html_file` | `packages/backend/src/services/map-service.ts:295-332` |
| `addHtmlFile` / `addHtmlFiles` 不变量 | `packages/backend/src/services/map-service.ts:400-454` |
| `writeNode` / `withWriteLock` / `nodeDir` | `packages/backend/src/services/map-service.ts:133, 180-181, 247` |
| `moveToTrash` / `restoreFromTrash`（`_trash` 先例） | `packages/backend/src/services/map-service.ts:1197-1299` |
| `renameNodeId`（整目录 move + 只重写顶层页 URL） | `packages/backend/src/services/map-service.ts:500-612` |
| `cloneSubtree`（只复制顶层页） | `packages/backend/src/services/map-service.ts:742-759` |
| 页面路由（两个 GET + versions） | `packages/backend/src/routes/pages.ts:7-10, 14-61, 63-135` |
| 历史预览（前缀匹配 + `htmlFiles[0]`） | `packages/backend/src/routes/history-routes.ts:11, 111-181, 243-280` |
| 历史预览测试是复制实现 | `packages/backend/src/routes/history-routes.test.ts:18-132, 253-300` |
| `git ls-tree` 排序 | `packages/backend/src/services/git-state-service.ts:261-269` |
| 内容搜索按文件出条目 | `packages/backend/src/services/content-search-service.ts:132-165`；`packages/backend/src/routes/search-routes.test.ts:125-150` |
| 导出/导入的顶层约束 | `packages/backend/src/services/share-service.ts:132-157, 195-197, 334-341` |
| `validateSafePath` 与 `_` 前缀写禁令 | `packages/backend/src/agents/path-guard.ts:25-73` |
| 第二套"找主页面" | `packages/backend/src/agents/agent-flow.ts:1592-1629` |
| 版本轮询（null 不触发 onStale） | `packages/frontend/src/hooks/usePageVersionPoller.ts:60-118`；`packages/frontend/src/hooks/pageFileUrl.ts:12-25` |
| 迁移脚本先例（dry-run 口径） | `packages/backend/src/scripts/migrate-v2.ts:12-21` |
| 测试发现规则（mock 作用域 / manifest 校验） | `packages/backend/scripts/run-tests.ts:57-89, 95-120, 147-169, 216-220` |
| Smoke manifest 现状 | `scripts/smoke.manifest.json:5, 120, 124, 138, 177` |
| 打包 E2E 覆盖面 | `scripts/packaged-e2e/basic.spec.mjs:14-39`、`nodes.spec.mjs:60-186`、`skill.spec.mjs:99-120` |
| 不 bump 版本的登记位置 | `docs/数据schema设计/数据格式 兼容升级方案.md:94-110, 126` |
| `html_files` 文档口径 | `docs/数据schema设计/数据模型与Schema.md:199, 636-644` |
