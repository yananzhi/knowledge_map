# 正文检索索引与缓存 — 数据修改入口分析

> 状态：**分析阶段**，尚未进入实现。本文先穷举"什么时候会修改节点正文"，再据此判断哪些入口可增量更新索引、哪些必须全量重建。
> 创建：2026-07-11

## Context（为什么做这件事）

当前正文检索 `ContentSearchService.search()` 每次被调用都**全量重建 minisearch 内存索引**（见 [content-search-service.ts:122-196](../../packages/backend/src/services/content-search-service.ts#L122-L196)）：遍历 `readFullMap` 拿到所有节点 → 逐文件读 HTML → `extractSearchableText` 提纯文本 → `new MiniSearch().addAll()`。提交 `78fc7fb` 的 message 明确写了"每次搜索全量重建内存索引（不落盘/不增量/不依赖 git）"。

首期规模（实测 ~900KB 纯文本）秒级可接受，但用户搜索体验上仍偏慢，且每次搜索都重复读盘 + 分词 + 建索引是纯浪费。

**目标方案（最简）**：把索引缓存到内存，**仅在节点正文被修改后才重建**，搜索时直接查缓存索引。这样搜索从"读盘 + 建索引 + 查询"降为"查询"。

要落地这个方案，必须先回答两个问题：
1. **哪些代码路径会修改节点正文？** —— 决定索引失效/重建的触发点
2. **能不能把"修改节点正文"抽成统一入口？** —— 决定是单点挂钩还是多点散挂

本文是对这两个问题的代码层穷举分析。

---

## 一、当前索引构建的精确位置

| 项 | 值 |
|---|---|
| 搜索入口路由 | [search-routes.ts:19](../../packages/backend/src/routes/search-routes.ts#L19) `GET /api/search/:userId/content?q=&mode=all\|any\|exact` |
| 搜索 service | [content-search-service.ts:116](../../packages/backend/src/services/content-search-service.ts#L116) `ContentSearchService` |
| **重建索引的精确位置** | [content-search-service.ts:122 `search()`](../../packages/backend/src/services/content-search-service.ts#L122) —— 每次调用 `search()`，在第 132-196 行完成"读全图 → 逐文件读 HTML → 提纯文本 → new MiniSearch → addAll" |
| 索引数据结构 | minisearch 实例（倒排），字段 `title`/`headings`/`body`，store `nodeId`/`htmlFile`/`title`/`body` |
| 文本提取 | [content-extract.ts:37 `extractSearchableText`](../../packages/backend/src/services/content-extract.ts#L37)（剥 script/style/LaTeX/标签，纯正则，无 DOM） |
| 实例化方式 | [search-routes.ts:16](../../packages/backend/src/routes/search-routes.ts#L16) `getSearchService = () => new ContentSearchService(...)` —— **每次请求 new 一个新实例**，索引随实例丢弃 |
| Electron 端 | [ipc-handlers.ts](../../packages/electron/src/ipc-handlers.ts) `content:search` channel，共用同一 service |

**结论**：索引既不跨请求缓存、也不落盘，每次搜索 = 一次完整重建。这正是要消除的浪费。

---

## 二、节点正文的存储格式

| 项 | 值 |
|---|---|
| 正文文件路径 | `{dataDir}/{userId}/nodes/{nodeId}/{filename}.html` |
| 节点元数据 | `{dataDir}/{userId}/nodes/{nodeId}/node.json`，含 `html_files: string[]` 列表 |
| 正文文件本身 | 完整 `<!DOCTYPE html>` 文档，含 `<script>`/`<style>`/LaTeX |
| viz 子文件 | `nodes/{nodeId}/viz/{filename}.html`（多步模式遗留，单文件模式不产生） |
| 索引文档粒度 | 一个 `IndexedDoc` = `{nodeId}|{htmlFile}`（同节点多 HTML 文件分别建索引） |

索引缓存的关键：**缓存键 = `{nodeId}|{htmlFile}`，缓存值 = 提纯后的 `{title, headings, body}`**。正文是否变 = 该文件内容是否变。

---

## 三、所有"修改节点正文"的入口穷举

节点正文修改分三个来源：**Agent 工具**、**REST 路由**、**Service 内部**。下表是完整清单。

### 3.1 Agent 工具（写正文的主体路径）

`MAP_DIRTY_TOOLS`（[agent-flow.ts:147](../../packages/backend/src/agents/agent-flow.ts#L147)，由工具 `mapDirty: true` 元数据派生）标记的 11 个写工具中，**直接写正文 HTML 的**有：

| 工具 | 写正文方式 | 位置 | 备注 |
|---|---|---|---|
| `create_node` | `mapService.addHtmlFile()` | [tools.ts:1328](../../packages/backend/src/agents/tools.ts#L1328) | 仅当传 `html` 参数时写 |
| `edit_html` | 主文件 `mapService.addHtmlFile()`；viz 文件 **直接 `fse.writeFile`** | [tools.ts:2152-2154](../../packages/backend/src/agents/tools.ts#L2152-L2154) | viz 分支绕过 addHtmlFile |
| `update_node` | `mapService.addHtmlFile()` | [tools.ts:2397](../../packages/backend/src/agents/tools.ts#L2397) | 仅当传 `html` 参数 |
| `merge_nodes` | `mapService.addHtmlFile()` | [tools.ts:2530](../../packages/backend/src/agents/tools.ts#L2530) | 合并产物写正文 |
| `add_intermediate_node` | `mapService.addHtmlFile()` | [tools.ts:2642](../../packages/backend/src/agents/tools.ts#L2642) | 中间节点写正文 |
| `review_animation` | `mapService.addHtmlFile()` | [review-animation-agent.ts:397](../../packages/backend/src/agents/review-animation-agent.ts#L397) | 审核后重写整页 |
| `delete_node` | 删除整个节点目录（moveToTrash/permanentDelete） | map-service | 正文随节点消失 |
| `move_node` | 不改正文，只改 parent | map-service | 正文内容不变，但**面包屑路径变** |
| `update_status` | 不改正文 | map-service | 不影响索引 |
| `add_relation` | 不改正文 | map-service | 不影响索引 |
| `evaluate_quiz_answers` | 不改正文 | map-service | 不影响索引 |

**关键观察**：Agent 写正文几乎都走 `mapService.addHtmlFile()`，**唯一例外是 `edit_html` 的 viz 分支直接 `fse.writeFile`**（[tools.ts:2152](../../packages/backend/src/agents/tools.ts#L2152)）——这是抽统一入口时必须收编的一处。

### 3.2 REST 路由（用户直接操作）

| 路由 | 改正文? | service 调用 | 位置 |
|---|---|---|---|
| `POST /api/map/:userId/nodes` | 否（只建空节点） | `addNode` | [map.ts:59](../../packages/backend/src/routes/map.ts#L59) |
| `PUT /api/map/:userId/nodes/:nodeId` | 否（只改 status） | `updateNodeStatus` | [map.ts:89](../../packages/backend/src/routes/map.ts#L89) |
| `POST /api/map/:userId/nodes/batch-delete` | **是**（删正文） | `batchPermanentDelete` | [map.ts:105](../../packages/backend/src/routes/map.ts#L105) |
| `POST /api/map/:userId/nodes/:nodeId/move` | 否（只改 parent） | `moveNode` | [map.ts:133](../../packages/backend/src/routes/map.ts#L133) |
| `POST /api/map/:userId/nodes/:nodeId/clone` | **是**（复制正文） | `cloneSubtree` → 内部 `fse.writeFile` 写 HTML | [map.ts:159](../../packages/backend/src/routes/map.ts#L159) |
| `POST /api/share/:userId/import` | **是**（批量导入正文） | `shareService.forkSubtree` → 内部 `fse.writeFile` | [share.ts:65](../../packages/backend/src/routes/share.ts#L65) |
| `POST /api/chat/:userId` | **是**（经 agent） | 走 3.1 的工具链 | [chat.ts](../../packages/backend/src/routes/chat.ts) |

**关键观察**：
- `cloneSubtree`（[map-service.ts:556](../../packages/backend/src/services/map-service.ts#L556)）和 `forkSubtree`（[share-service.ts:327](../../packages/backend/src/services/share-service.ts#L327)）**都直接 `fse.writeFile` 写 HTML，绕过 `addHtmlFile`**。
- 这意味着"统一入口"不能只靠改 `addHtmlFile`，要么收编这些直接写、要么在更高层（路由/snapshot 层）挂钩。

### 3.3 直接写 HTML 的全部位置（绕过 addHtmlFile 的"漏网点"）

| 位置 | 场景 |
|---|---|
| [tools.ts:2152](../../packages/backend/src/agents/tools.ts#L2152) | `edit_html` 的 viz 分支 |
| [map-service.ts:556](../../packages/backend/src/services/map-service.ts#L556) | `cloneSubtree` 复制源节点 HTML |
| [share-service.ts:327](../../packages/backend/src/services/share-service.ts#L327) | 导入 ZIP 时写每个 HTML |
| [git-state-service.ts:376](../../packages/backend/src/services/git-state-service.ts#L376) | `restoreSnapshot` 回退时重写所有文件 |
| [map-service.ts:556](../../packages/backend/src/services/map-service.ts#L556) | （同上 clone） |

**`restoreSnapshot` 是个特殊点**：它批量重写全部节点文件，本质等于"全量数据替换"。

---

## 四、现有的"数据修改感知"基础设施（可直接复用）

### 4.1 `mapService.bumpRevision(userId)` —— 内存修订号

[map-service.ts:95-132](../../packages/backend/src/services/map-service.ts#L95-L132)

- 每用户一个内存计数器 `mapRevisions: Map<string, number>`
- 在**逻辑操作边界**（chat turn end、REST 直写、import）bump，**不是每次 writeNode 都 bump**（避免半成品树被 poll 到）
- 不落盘、重启归零
- 现有调用点（全部在 routes 层，与 snapshot 同一拨人）：

| 调用点 | 位置 | 触发条件 |
|---|---|---|
| chat turn end | [chat.ts:228-230](../../packages/backend/src/routes/chat.ts#L228-L230) | `turnHadWrite` 为真时（onWriteTool 回调标记） |
| add node | [map.ts:81](../../packages/backend/src/routes/map.ts#L81) | POST node 后 |
| update node status | [map.ts:95](../../packages/backend/src/routes/map.ts#L95) | PUT status 后 |
| batch-delete | [map.ts:123](../../packages/backend/src/routes/map.ts#L123) | 删后 |
| move | [map.ts:146](../../packages/backend/src/routes/map.ts#L146) | 移动后 |
| clone | [map.ts:172](../../packages/backend/src/routes/map.ts#L172) | 克隆后 |

**注意缺口**：`share.ts` import 没调 bumpRevision，clone 的 bumpRevision 在路由层但 clone 写正文在 service 层 `fse.writeFile`。

### 4.2 `onWriteTool` 回调 —— agent 写工具完成信号

[agent-flow.ts:208-223](../../packages/backend/src/agents/agent-flow.ts#L208-L223)

- 每个**非 readOnly** 工具执行完触发一次（同 turn 多写工具只触发一次，取首次）
- [chat.ts:183](../../packages/backend/src/routes/chat.ts#L183) 用它置 `turnHadWrite = true`
- 工具 readOnly 清单（不触发）：`get_node`/`search_html`/`read_html_range`/`search_nodes`/`lookup_manual`/`extract_quiz_questions`/`explore_html`
- mapDirty 清单（触发，11 个）：`create_node`/`update_status`/`move_node`/`add_relation`/`delete_node`/`edit_html`/`update_node`/`merge_nodes`/`add_intermediate_node`/`evaluate_quiz_answers`/`review_animation`

### 4.3 git snapshot —— `gitStateService.autoCommitIfAvailable`

[git-state-service.ts:66](../../packages/backend/src/services/git-state-service.ts#L66)，`pre-`/`post-` 包裹模式，全部在 routes 层：

| 触发点 | 位置 | message 前缀 |
|---|---|---|
| chat pre/post-prompt | [chat.ts:187,236](../../packages/backend/src/routes/chat.ts#L187) | `pre-prompt:`/`post-prompt:` |
| batch-delete pre | [map.ts:120](../../packages/backend/src/routes/map.ts#L120) | `pre-batch-delete:` |
| move pre | [map.ts:144](../../packages/backend/src/routes/map.ts#L144) | `pre-move:` |
| clone pre | [map.ts:170](../../packages/backend/src/routes/map.ts#L170) | `pre-clone:` |
| import pre/post | [share.ts:79,89](../../packages/backend/src/routes/share.ts#L79) | `pre-import:`/`post-import:` |
| replay pre/post | [replay-routes.ts:129,183](../../packages/backend/src/routes/replay-routes.ts#L129) | `pre-replay:`/`post-replay:` |
| session delete/title | [chat.ts:68,94](../../packages/backend/src/routes/chat.ts#L68) | `pre-delete-session:`/`session-title:` |
| data migrate | [data-migrators.ts:569,584](../../packages/backend/src/services/data-migrators.ts#L569) | `pre-migrate:`/`migrate:` |
| debug per-tool | [wrapTool.ts:168,181](../../packages/backend/src/agents/wrapTool.ts#L168) | `debug:pre:`/`debug:post:`（仅 enableDebugCommits） |

**核心洞察**：snapshot 已经把"所有修改数据的点"用 `pre-`/`post-` 包裹封住了。这正是用户说的"参考 git snapshot 的地点"——**索引失效点应该复用同一批包裹边界**。

---

## 五、能不能抽成统一入口？—— 结论

### 5.1 写正文 HTML 的入口拓扑

```
Agent 工具（6 处）──┐
                    ├──> mapService.addHtmlFile()   ← 主入口（7/9 写路径走它）
REST clone/import ──┤
                    ├──> fse.writeFile 直接写       ← 漏网点（3 处：edit_html viz / clone / import）
agent edit_html viz─┘
git restoreSnapshot ────> fse.writeFile 批量重写    ← 全量替换
```

### 5.2 抽象难度评估

| 方案 | 可行性 | 代价 |
|---|---|---|
| **A. 把所有 HTML 写入都收编进 `mapService.addHtmlFile()`，在它内部挂钩索引失效** | 中 | 需改 cloneSubtree/forkSubtree/edit_html-viz 三处直接写改为调 addHtmlFile；addHtmlFile 现在还会 `readNode + writeNode`（更新 html_files 列表），clone/import 不需要这个副作用，要么拆 addHtmlFile 为 `writeHtmlFile`（纯写文件 + 失效）+ `addHtmlFile`（含列表维护） |
| **B. 不抽统一入口，在 routes 层的 snapshot 包裹边界挂钩索引失效（与 bumpRevision 同位置）** | 高 | 复用现成 `pre-`/`post-` 包裹点和 `bumpRevision` 机制；service 层直接写不改。失效粒度是"操作级"而非"文件级" |
| **C. service 层挂钩：在 MapService 内部所有写 HTML 的地方发失效信号** | 中 | 需给 MapService 注入索引失效回调（依赖反转），且 share-service/git-state-service 的直接写也要注入 |

### 5.3 推荐结论

**推荐方案 B 作为索引缓存的失效机制**（操作级失效 + 懒重建），理由：

1. snapshot 包裹边界已经覆盖了所有修改入口（第三节穷举的每一处都有对应 `pre-`/`post-`），**等于"凡是改正文的地方都已经被挂钩"**，零遗漏。
2. `bumpRevision` 已是同款机制、同款调用点，索引失效可复用这套计数器或新增一个平行的 `indexVersion`。
3. service 层直接写 HTML 的漏网点（clone/import/edit-viz/restore）不需要逐个收编，降低改动面和回归风险。
4. 与现有"逻辑操作边界 bump"哲学一致：不在每次 writeNode 触发，避免半成品索引。

---

## 六、增量 vs 全量重建分类（针对每个修改入口）

用户要求：能增量就增量，不好区分就全量。下面按"修改是否可定位到具体 `{nodeId}|{htmlFile}` 文档"分类。

### 6.1 可增量更新的入口（改的是已知单文档/已知文档集）

| 入口 | 改了哪些文档 | 增量动作 |
|---|---|---|
| `create_node`（带 html） | 新增 1 个 `{nodeId}\|{file}` | 索引 `add` 一个 doc |
| `edit_html`（主文件） | 改 1 个 `{nodeId}\|{file}` | 索引 `remove` 旧 + `add` 新（minisearch 支持 `remove` + `add`） |
| `edit_html`（viz 文件） | 改 1 个 `{nodeId}\|viz/{file}` | 同上 |
| `update_node`（带 html） | 改/增 1 个 `{nodeId}\|{file}` | remove + add |
| `merge_nodes` 产物 | 增 1 个文档（合并产物） | add |
| `add_intermediate_node` | 增 1 个文档 | add |
| `review_animation` | 改 1 个文档（整页重写） | remove + add |
| `move_node` | **正文不变，但面包屑变** | 不动索引，搜索时实时算面包屑（现状已是实时算，[content-search-service.ts:210](../../packages/backend/src/services/content-search-service.ts#L210)）——**无需重建** |
| `update_status` | 正文不变 | 无需动 |
| `add_relation` | 正文不变 | 无需动 |
| `evaluate_quiz_answers` | 正文不变 | 无需动 |
| `delete_node` | 删 1 个节点的所有文档 | 索引 `remove` 该 nodeId 下所有 doc |

**以上都是"已知 nodeId + htmlFile"的精确修改，minisearch 的 `add`/`remove` API 原生支持增量。**

### 6.2 必须全量重建的入口（改的是不确定的大批文档）

| 入口 | 为什么必须全量 | 重建时机 |
|---|---|---|
| `cloneSubtree` | 递归复制整个子树，产物的 nodeId 全是新 ID 前缀拼接的，数量不定；且直接 `fse.writeFile` 不经 addHtmlFile | post-clone 后全量重建 |
| `forkSubtree`（import ZIP） | 批量导入任意数量节点，nodeId 经 id_prefix 重映射，无法预先枚举 | post-import 后全量重建 |
| `restoreSnapshot`（回退） | 批量重写全部文件，等于全量数据替换 | 回退后全量重建 |
| `data-migrators`（升级数据版本） | 可能改写所有 node.json / 正文 | 迁移后全量重建 |
| **backend 重启** | 内存索引丢失 | 首次搜索时懒重建（或启动时按需） |
| **chat turn 中途崩溃** | 半成品状态，索引不可信 | 不重建（保持旧索引或标记失效），等 post-prompt 或下次操作 |

### 6.3 分类原则总结

> **能否增量 = 修改时是否精确知道"哪些 `{nodeId}\|{htmlFile}` 文档变了"**

- Agent 单文档编辑类（create/edit/update/merge/intermediate/review/delete）→ **可增量**，且都有 `mapService.addHtmlFile` 或 delete 路径作为挂钩点
- 批量类（clone/import/restore/migrate）→ **全量重建**，挂钩在 routes 层 post- 边界
- 纯结构类（move/status/relation/quiz）→ **不动索引**

---

## 七、给后续实现的输入（下一步，不在本文实现）

基于以上分析，后续索引缓存方案的关键设计点：

1. **失效信号**：复用 routes 层 snapshot/bumpRevision 同款包裹边界，新增一个"索引脏"标记（per user）。dirty 时下次搜索前重建，不 dirty 时直接查缓存。
2. **重建策略**：
   - 单文档修改 → 走 `addHtmlFile`/delete 挂钩点，minisearch `add`/`remove` 增量
   - 批量操作 → post- 边界全量重建（lazy：标记 dirty，首次搜索时重建）
3. **统一入口收编**（可选优化，非必须）：把 `edit_html` viz 分支、`cloneSubtree`、`forkSubtree` 的直接 `fse.writeFile` 改为走 `mapService.writeHtmlFile()`（新拆出的纯写函数），在该函数内挂钩索引增量。这是方案 A，可作为第二阶段优化，第一阶段先用方案 B 的"操作级 dirty 标记 + 懒重建"零遗漏跑通。
4. **move_node 特例**：面包屑实时算，索引不动——但要确认 `buildBreadcrumb` 在搜索时总是拿最新 `readFullMap`（现状是的），否则 move 后面包屑会过期。
5. **双模式注意**：`ContentSearchService` 被 HTTP route 和 Electron IPC 共用，索引缓存必须放在 service 内（不能放 routes 层），否则两端各有一份缓存会不一致。

---

## 附录：关键文件清单

| 文件 | 作用 |
|---|---|
| [content-search-service.ts](../../packages/backend/src/services/content-search-service.ts) | 搜索 + 每次重建索引（要改） |
| [content-extract.ts](../../packages/backend/src/services/content-extract.ts) | HTML 提纯文本（纯函数，缓存复用） |
| [search-routes.ts](../../packages/backend/src/routes/search-routes.ts) | HTTP 搜索入口（每次 new 实例，要改） |
| [map-service.ts](../../packages/backend/src/services/map-service.ts) | addHtmlFile/bumpRevision/clone/move/delete（写正文主入口 + 失效信号源） |
| [share-service.ts](../../packages/backend/src/services/share-service.ts) | forkSubtree 直接写 HTML（漏网点） |
| [git-state-service.ts](../../packages/backend/src/services/git-state-service.ts) | autoCommitIfAvailable/restoreSnapshot（snapshot 包裹边界 + 全量替换点） |
| [tools.ts](../../packages/backend/src/agents/tools.ts) | 11 个 mapDirty 工具，6 个直接写正文 |
| [agent-flow.ts](../../packages/backend/src/agents/agent-flow.ts) | MAP_DIRTY_TOOLS + onWriteTool 回调 |
| [chat.ts](../../packages/backend/src/routes/chat.ts) | pre/post-prompt snapshot 包裹 + bumpRevision |
| [map.ts](../../packages/backend/src/routes/map.ts) | REST 写操作 + pre snapshot + bumpRevision |
| [share.ts](../../packages/backend/src/routes/share.ts) | import pre/post snapshot（缺 bumpRevision） |
