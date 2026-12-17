# 节点 ↔ 页面「绑定」显式化设计（`primary_html_file`）

> 本文只做设计，不改任何源码/测试/配置。
> 上游依据：[`plan/bug追踪/bug-update_node-隐式新建页面导致绑定漂移.md`](../bug追踪/bug-update_node-隐式新建页面导致绑定漂移.md) §2.1 / §2.2 / §6.5 / §12.9；[`plan/tmp/todo/2026-09-19-binding-drift-leftovers.md`](./todo/2026-09-19-binding-drift-leftovers.md) §5。
> 实测数据：2026-09-19 线上 `http://180.76.60.240:5173/api/map/default`（只读）——`_version=13`、`migration_failed=false`、**373** 个节点、**3** 个多文件节点。逐节点表见附录 A。

---

## 1. TL;DR

**推荐 A 案：加字段 `primary_html_file`，但语义是「兜底 + 冻结」，不是「强制」。** 分 4 期落地，**P0-a / P0-b 严格零行为变化**，P1 收紧写侧，P2 可选。

理由（三句话）：

1. **只有 A 能做到"迁移即冻结现状"**：`primary_html_file = 迁移前 pickPrimaryHtmlFile(磁盘文件, nodeId)`，373 个节点里 3 个多文件节点的显示页**零翻转**（附录 A）。B 案依赖 `node.json` 的写入顺序，而该顺序当前**不可信**（`readFullMap` 用磁盘字母序覆盖它，`map-service.ts:313-318`），且无法从 `/api/map` 反查（API 返回的就是被覆盖后的顺序）⇒ B 的迁移结果**不可预测**；C 案**确定会翻转 1 个线上节点**（`math-cube-nets-threethree-demo`，见事实 3 / 附录 A）。
2. **A 案把"绑定"从隐式派生升级为数据**，于是 `resolveHtmlWriteTarget` / `guard` 的"绑定是否被改写"判定从**猜**变成**比**：已绑定节点新增任何文件名都不再改变用户看到的页面（旧 bug 的症状在构造上消失），改绑只由显式 `switch_display_page` 触发。
3. **代价有界且集中在后端**：字段可空（`string | null`），缺失 = 未绑定 = 回落旧派生规则 ⇒ 旧数据/旧包天然兼容，无需 `CURRENT_FORMAT_VERSION` bump；`readFullMap` 对外的单数 `html_file` 契约不变 ⇒ 前端零改动。

分期与录制影响：

| 期 | 内容 | 行为变化 | 工具 `inputSchema` | 录制（`computePromptHash`） |
|---|---|---|---|---|
| **P0-a** | schema + 版本 13→14 + 纯 migrator（no-op）+ 版本化 schema 快照 + 读侧「字段优先、缺失回落」 | 无（字段处处为 null） | 不变 | **不失效** |
| **P0-b** | 存量回填（`upgradeUserData` 写盘后 + `forkSubtree` 写盘后）+ 幂等 + 冻结回归 | 无（回填值 = 当时的派生值） | 不变 | **不失效** |
| **P1** | 写侧维护字段 + `html-target`/`guard` 判定式改用字段 + 其余读侧口径收口 | 有（**收紧**：新增文件不再抢绑定；`switch_display_page` 成为唯一改绑开关） | 不变（只改代码/描述） | **不新增失效**（`inputSchema` 未变） |
| **P2（可不做）** | 工具参数/skill 文本/前端展示多页/线上 3 节点清理 | 有 | **变** | ⚠️ **会失效**，必须与已欠的那次全量重录合并 |

⚠️ 录制现状前提（leftovers §1）：M3 已改 `update_node.switch_display_page` / `merge_nodes.keep_pages` 的 `inputSchema`，**当前约 55 份录制已是旧 hash**，全量重录（`--test-concurrency=1`，约 1.5h，判据 `skipped=0`）尚未做完。因此 **P2 一旦动 `inputSchema`，必须搭这次重录的车，否则要录两遍**。P0/P1 不加剧这笔欠账。

---

## 2. 三案对比表

| 维度 | **A. 加字段 `primary_html_file?: string \| null`** | **B. 约定 `html_files[0]` 即绑定页** | **C. 维持派生 + 取消 `{nodeId}.html` 读侧特权** |
|---|---|---|---|
| **正确性** | ✅ 绑定是数据，判定=比较；新文件永不自作主张抢绑定（构造上消除漂移） | ⚠️ 绑定仍是"数组顺序"这一隐式约定；且必须先修 `readFullMap` 的磁盘排序覆盖，否则 `[0]` = 字母序第一，与"顺序"无关 | ⚠️ 仍是派生：磁盘字母序 / 磁盘增删都会改变显示页；只是把隐式规则从"规范名优先"换成"字母序第一" |
| **改动面** | 中：`shared` schema + migrator + `map-service` 读写 + `html-target` + `guard` + `share.forkSubtree` + `data-migrators` | 中：`readFullMap` 顺序语义重写（磁盘 vs node.json 的合并规则）+ 所有依赖 `html_files` 顺序的读侧 | 小：`pickPrimaryHtmlFile` 一处 + 读侧口径说明 |
| **数据迁移代价** | 需 bump `13→14` + migrator + 版本化映射 + 升级测试；回填须在**写盘后**（纯 migrator 无 fs，事实 6） | 严格说不改 schema 也能做（`html_files` 语义变了），**但"冻结现状"做不到**：`node.json` 现有顺序无法从 API 反查，也不等于当前显示页 | 同样需要"冻结"才安全 ⇒ 实际也要数据版本变更；否则线上显示页当场翻转 |
| **对既有数据的影响** | 237 个有页面节点被回填（值 = 当时的 `html_file`），**显示页零翻转**；136 个零文件节点保持 `null` | 3 个多文件节点中至少 1 个（可能更多）**翻转**；单文件节点不受影响 | **确定翻转 1 个**：`math-cube-nets-threethree-demo` 变为 `math-cube-nets-33-demo.html`（30103B） |
| **对导入导出语义的影响** | `packZip` 原样拷贝 node.json（`share-service.ts:125-126`）⇒ manifest 结构不变，**`CURRENT_FORMAT_VERSION` 不 bump**；`_version<=13` 的旧包导入后字段缺失 → 回落派生（显示页与导入者导入前一致），随后在 `forkSubtree` 写盘后回填 | 旧包导入后 `html_files` 的顺序决定绑定 ⇒ 依赖导入是否保序；风险更高（`readFullMap` 覆盖 + 导入过滤文件名） | 旧包导入的显示页取决于字母序 ⇒ 同一包导入到不同机器结果一致，但会与包作者的意图不同 |
| **对录制与提示词的影响** | P0/P1 **零影响**（不改 `inputSchema`）；P2 改工具参数才失效 | 零影响（不改工具） | 零影响（不改工具） |
| **回滚难度** | 中：**数据版本递增是单向门** —— 回滚代码后老代码读到 `_version=14` 会不认（`SUPPORTED_DATA_VERSIONS` 不含 14）；必须同时把数据降级（删字段 + `_version` 改回 13）。但字段可空 ⇒ 只删字段不改版本也能被 P0-a 之后的新代码读 | 低（纯读侧逻辑，改回即可），但**已被翻转的显示页不会自动回滚**（除非重建顺序） | 低（一行优先级），同样不会自动回滚被翻转的显示页 |

**结论：A > B > C。** 推荐 A，B 留作"若拒绝数据版本变更时的退路"，C 不建议（唯一优点是改动小，代价是当场翻一个线上节点的显示页，且没有解决"派生规则不可见"的根因）。

---

## 3. 推荐方案（A）的具体设计

### 3.1 字段语义

```ts
// packages/shared/src/schemas/map.ts（当前 KnowledgeNodeSchema，:117-132）
primary_html_file: z.string().nullable().default(null),
```

- **语义**：该节点「默认显示给用户的那个页面」（binding），**不是**「唯一页面」。多页设计（§2.7）保持不变。
- **三态**：
  - `null` / 字段缺失 = **未绑定** → 按 §3.2 回落派生（旧数据、旧包、零文件节点全落这里）。
  - `"x.html"` 且文件在磁盘上 = **已绑定** → 读侧直接用它，不再看排序、不再看规范名。
  - `"x.html"` 但文件不在磁盘/不在 `html_files` 里 = **失效绑定** → 回落派生 + `logWarn`（不抛错；导入时文件名被过滤的场景会命中，如 `science-stevenson-replace-sun-intro` 的 `stevenson-replace-sun.html.html` 被页面路由拒绝）。
- **不放进 `tools-schemas.ts` 的 `inputSchema`**（P0/P1）：agent 不需要知道这个字段，改绑走已有的 `switch_display_page`。

### 3.2 读取优先级（唯一事实来源）

```
node.primary_html_file（存在且文件在磁盘）        ← 字段（新增）
  └─ 否则 pickPrimaryHtmlFile(diskFiles, nodeId)  ← 旧规则，纯兜底，{nodeId}.html 优先 → 字母序第一
       └─ 否则 null（无页面）
```

建议在 `packages/backend/src/services/map/html-files.ts` 增加一个纯函数包装（**不复制规则**，只做优先级）：

```ts
export function pickBoundOrDerivedPrimary(
  node: { primary_html_file?: string | null },
  files: readonly string[],
  nodeId: string,
): string | null
```

它同时是迁移取值器（§6）与自愈判定器，供 `map-service` / `html-target` / `guard` / `html-archive` / `history-routes` 共用。

`readFullMap`（`map-service.ts:295-332`）**不修** `html_files` 的磁盘排序覆盖 —— A 案下 `html_files` 只是"这个节点有哪些页面"的清单，顺序不再是语义（这正是 A 优于 B 的地方）。仅把 `html_file` 改为 `pickBoundOrDerivedPrimary(node, htmlFiles, nodeId) ?? undefined`。

### 3.3 写侧谁负责维护

| 场景 | 位置 | 规则 |
|---|---|---|
| 新建节点 | `map-service.addNode`（`:363-398`） | `primary_html_file: null`（无页面） |
| 首次写页面 | `map-service.addHtmlFiles`（`:421-454`） | 未绑定 ⇒ **冻结**为 `pickPrimaryHtmlFile(nextFiles, nodeId)`（= 本次落盘后的派生结果，与旧行为一致） |
| 追加页面（不改显示页） | 同上 | 已绑定 ⇒ **保持字段不变**（旧 bug 的症状在这里消失） |
| 显式改绑 | 同上 + `opts.allowBindingChange===true`（来自 `update_node.switch_display_page=true`） | 字段 = **本次写入的那个文件** |
| 新增节点（agent 路径） | `agents/tools/map-tools.ts`（`create_node` 分支） | 不带字段（null） |
| 合并/整合页 | `map-tools.ts:649-700`（`update_node`）、`:950`（`combine_pages`/`merge_nodes` 骨架，`tools/map-merge.ts`） | 走 `addHtmlFiles`，按上表；整合页写成 `{merged_node_id}.html` 时仍需显式声明改绑（与现状一致） |
| 归档 | `map/html-archive.ts:54-65` | 归档后展示页推导改用 `pickBoundOrDerivedPrimary`；已绑定且不归档绑定页 ⇒ 字段不变；归档绑定页本身 ⇒ 必须先显式改绑（现有提示语 `:100` 同步措辞） |
| 节点复制/移动/合并 | `map-service.ts:534 / 696`、`map-tools.ts:785-800` | 字段随 node.json 一起走（文件名不变 ⇒ 绑定仍有效）；**待确认**：复制时是否重写 `html_files`（若重写为磁盘重扫，需一并决定字段） |
| **存量迁移** | `data-migrators.upgradeUserData`（`:854`）**写盘之后**；`share-service.forkSubtree`（`:283`）**写盘之后** | 仅当 `primary_html_file == null && 磁盘有 html` 时回填（幂等） |
| 读路径 | `readFullMap` / `get_node` / `search_html` | **只派生、不落盘**（禁止读时写盘） |

> `writeNode`（`map-service.ts:261`；**2026-09-19 复核**：写稿时为 `:254`，S2 归档改动后行号下移 7 行）**不**做绑定维护：它是纯写盘函数，加 fs 探测会让每次状态更新都 `readdir`，且会让"读时写盘"从后门回来。绑定只由 `addHtmlFiles` 与两个迁移入口写。

### 3.4 与 `pickPrimaryHtmlFile` 的关系：**兜底 + 迁移取值器，不替代**

- 保留为纯函数（`html-files.ts:36-41`），继续被 `html-target.ts` / `guard.ts` / `html-archive.ts` / `history-routes.ts` 复用。
- 字段存在时的作用只剩两处：① 失效绑定的自愈目标；② 未绑定节点首次写入时的冻结值 / 未迁移节点的读侧结果。
- `findPrimaryHtmlFile`（`:45-50`，带 fs 的版本）逐步只在迁移回填与 `resolveHtmlWriteTarget` 内部使用。

### 3.5 `switch_display_page` 语义是否随之变化

**变强，且更清晰**：它从"绕过 guard 拒绝的令牌"升级为**唯一能改绑定的开关**，并且结果**显式落盘**。

| | 旧（现状） | 新（A 案 P1 之后） |
|---|---|---|
| 计算显示页 | 每次都按派生规则算 | 已绑定 ⇒ 读字段；未绑定 ⇒ 派生 |
| 默认写入 | 若新文件名会成为派生主文件 ⇒ **报错拒绝**（`BindingChangeError`） | 新增文件**永不**改变绑定 ⇒ 直接放行（无需报错） |
| `switch_display_page=true` | 关掉检查，让派生规则自然算出新主文件 | 显式把 `primary_html_file` 设为本次写入的文件 |
| 判定式 | 比较"写前派生主文件 vs 写后派生主文件" | 比较"写前绑定值 vs 写后绑定值"（字段 + 未绑定时的冻结值） |

**待确认**：`switch_display_page=true` 但本次没写任何文件（纯元数据更新）应如何处置 —— 建议拒绝并给明确错误（否则语义悬空）。

---

## 4. 改动清单（`file:line` + 函数 + 要点）

### 4.1 shared

| 位置 | 函数/对象 | 要点 |
|---|---|---|
| `packages/shared/src/schemas/map.ts:6` | `CURRENT_DATA_VERSION` | `13 → 14` |
| `packages/shared/src/schemas/map.ts:9` | `SUPPORTED_DATA_VERSIONS` | 追加 `14`（保持 `[1..14]` 连续） |
| `packages/shared/src/schemas/map.ts:116-132` | `KnowledgeNodeSchema` | 新增 `primary_html_file: z.string().nullable().default(null)`；顺带修正 `:116` 的过期注释（"V7 (current)" 实际服务 7..13） |
| `packages/shared/src/schemas/map.ts:134-139` | `resolveNodeSchema` | 新增 `KnowledgeNodeV13Schema`（改动前形状的快照，**不含新字段**）；`if (version <= 13) return KnowledgeNodeV13Schema;`，`>= 14` 返回当前 schema |
| `packages/shared/src/schemas/map.ts:85-114` | `KnowledgeNodeV1Schema` / `V6Schema` | **不动**（历史快照语义：解析老版本不应凭空获得新字段） |
| `packages/shared/src/schemas/map.test.ts:157-163` | 版本锁用例 | `CURRENT_DATA_VERSION === 14`、`SUPPORTED_DATA_VERSIONS === [1..14]`（事实 7） |

### 4.2 backend / 服务层

| 位置 | 函数 | 要点 |
|---|---|---|
| `packages/backend/src/services/map/html-files.ts:36-41` | `pickPrimaryHtmlFile` | 保持不变；**新增** `pickBoundOrDerivedPrimary`（§3.2） |
| `packages/backend/src/services/map-service.ts:295-332` | `readFullMap` | `html_file = pickBoundOrDerivedPrimary(node, htmlFiles, nodeId) ?? undefined`；`html_files` 仍取磁盘排序（A 案下顺序无绑定语义）；失效绑定 `logWarn` |
| `packages/backend/src/services/map-service.ts:254` | `writeNode` | 不改行为；仅确保新字段随 node.json 落盘（zod 默认值会注入 `null`，注意**不要**让默认值覆盖已存在的绑定值） |
| `packages/backend/src/services/map-service.ts:363-398` | `addNode` | 显式 `primary_html_file: null` |
| `packages/backend/src/services/map-service.ts:408-454` | `addHtmlFile` / `addHtmlFiles` | 写盘后按 §3.3 表设置字段；`allowBindingChange=true` ⇒ 字段 = 本次写入文件；否则保持/首冻。**不得**用磁盘重扫决定字段（`:419-420` 注释里的老坑同源） |
| `packages/backend/src/services/map-service.ts:534 / 696` | 复制/移动节点 | 字段随 node.json 复制；**待确认**是否重写 `html_files` |
| `packages/backend/src/services/map/html-target.ts:52-70` | `resolveHtmlWriteTarget` | `currentPrimary` 改为绑定值（字段优先）；`nextPrimary` 改为"写入后的绑定值"；返回值增加 `nextBinding` 供调用方落盘；`allowBindingChange` 语义不变（= 显式改绑） |
| `packages/backend/src/services/map/html-archive.ts:54-65 / :100` | 归档展示页推导 / 拒绝提示语 | 改用 `pickBoundOrDerivedPrimary`；提示语里的"展示页"定义随 §3.5 更新 |
| `packages/backend/src/agents/guard.ts:452-490` | `checkHtmlBindingChange`（判定矩阵第 6 行） | 判定式改为"绑定值是否变化"：`switch_display_page===true` 仍短路放行（`:464`）；已绑定节点写"排序靠前"的新文件**不再**命中拒绝分支；错误文案里的"会换掉用户当前看到的页面"需按字段语义重写 |
| `packages/backend/src/agents/tools/map-tools.ts:633 / 649-700` | `update_node` | 缺省 `html_filename` 复用当前主文件（已落地）→ 改为复用**绑定值**；写盘后回执 `:761` 附近的"显示页面"字段取自绑定结果 |
| `packages/backend/src/agents/tools/map-tools.ts:950`、`tools/map-merge.ts` | `combine_pages` / `merge_nodes` 骨架 | 整合页写入后显式设绑定（现状依赖 `{merged_node_id}.html` 规范名，A 案下可去掉这层隐式依赖） |
| `packages/backend/src/services/page-gen-spec.ts:234` | 读 `node.html_files` | 口径收口：改读绑定值（与 `readFullMap` 一致） |
| `packages/backend/src/routes/history-routes.ts:173-175` | 历史预览 `html_file` | 已修为 `pickPrimaryHtmlFile` → 改为 `pickBoundOrDerivedPrimary`（与主显示页保持同一口径） |
| `packages/backend/src/services/content-search-service.ts:139-140` vs `packages/frontend/src/components/NodeSearch.tsx:253` | 搜索结果页 vs 点击打开页 | leftovers §6 记录的已知不一致；建议随本任务一并对齐（**待确认**是否纳入 P1 范围） |

### 4.3 迁移 / 导入导出

| 位置 | 函数 | 要点 |
|---|---|---|
| `packages/backend/src/services/migration/pure.ts:90-97` | 新增 `upgradeNodeV13toV14` | **只能 no-op**（事实 6：纯 migrator 没有 fs，算不出派生主文件）；在 `nodeDataMigrators` 注册 `13` |
| `packages/backend/src/services/data-migrators.ts:839 / 854` | `readDataVersion` / `upgradeUserData` | 在节点**写盘之后**调用共享回填 helper（见下），并对每个补填写 `logWarn`（可搜索：`msg: "backfill primary_html_file"`、`nodeId`） |
| 新增（建议放 `packages/backend/src/services/migration/` 或 `map-service`） | `backfillPrimaryHtmlFile(userId, nodeId)` | 唯一有 fs 的回填入口：`null && 磁盘有 html` ⇒ 设为 `pickPrimaryHtmlFile(diskFiles, nodeId)` 并 `writeNode`；二次调用 no-op（幂等） |
| `packages/backend/src/services/share-service.ts:107-126` | `packZip` | **不改**；原样拷贝 node.json ⇒ manifest 结构不变 ⇒ **`CURRENT_FORMAT_VERSION` 不 bump**（事实 5） |
| `packages/backend/src/services/share-service.ts:283` | `forkSubtree` | 写盘后对每个导入节点调用回填 helper（这是旧包导入的唯一补填时机） |
| `packages/backend/src/services/share-service.ts:327-334` | 导入保留包内原文件名 | 与回填顺序耦合：**先落文件、再回填**，否则会算出 null |
| `packages/backend/src/services/share-migrators.ts` | `CURRENT_FORMAT_VERSION` / `upgradeManifest` | **不动**（事实 5） |
| `packages/backend/src/services/data-migrators.test.ts:1756 / 1759 / 1762` | 硬编码 13 的锁 | 同步为 14（事实 7） |

### 4.4 前端

**不需要读新字段。** 前端消费的是 `readFullMap` 输出的单数 `html_file`（地图 / TabBar / PageViewer / 历史预览），API 契约不变 ⇒ 零改动。
**待确认（P2 可选）**：若要在节点上显示"该节点共 N 页"，才需要把 `html_files` / `primary_html_file` 暴露为 UI 概念（当前 `html_files` 已在 API 里，属于可用但未消费）。

---

## 5. 数据格式合规四件套

| 项 | 结论 |
|---|---|
| **① `CURRENT_DATA_VERSION`** | `13 → 14`（`packages/shared/src/schemas/map.ts:6`）；`SUPPORTED_DATA_VERSIONS` 追加 14（`:9`）。理由：node.json 新增字段，属"影响 node.json 字段的变更"，按 `CLAUDE.md`「修改数据格式时」硬规范必须递增 |
| **② migrator 写在哪** | `packages/backend/src/services/migration/pure.ts`：新增 `upgradeNodeV13toV14`，**内容是 no-op（`return raw`）**，在 `nodeDataMigrators`（`:97`）注册 `13`。⚠️ 事实 6：纯 migrator 没有 fs，**算不出派生主文件**，所以补填必须放在**写盘之后** —— `data-migrators.upgradeUserData`（`:854`）与 `share-service.forkSubtree`（`:283`）各调一次共享 helper `backfillPrimaryHtmlFile`。**这是本设计的核心约束，不可省略**；若只在纯 migrator 里"尽力而为"，迁移后所有节点的绑定都会是 null（= 没迁移） |
| **③ 版本化 schema 映射** | `map.ts` 新增 `KnowledgeNodeV13Schema`（改动前形状快照，无新字段）+ `resolveNodeSchema`（`:134-139`）加 `version <= 13` 分支。因为新字段可空+带默认，**即使不加快照也能 parse**，但硬规范要求"更新版本化 schema 映射"，且快照能防"老版本节点被注入新字段后又被写回"的静默升级 |
| **④ 升级测试** | 放 `packages/backend/src/services/data-migrators.test.ts`（+ `packages/shared/src/schemas/map.test.ts:157-163` 版本锁）。断言：迁移后**每个有页面节点** `primary_html_file === 迁移前该节点 html_file`；零文件节点为 `null`；**二次运行 node.json 字节不变**（幂等）；老版本（`_version<=13` 且无字段）parse 不报错 |

---

## 6. 迁移策略

**原则：迁移即冻结现状。** `primary_html_file = 迁移前 pickPrimaryHtmlFile(磁盘文件, nodeId)`，也就是迁移前 `readFullMap` 给出的 `html_file`。于是"迁移后显示页不变"是一条**可测的不变量**（§7 回归用例）。

**覆盖面（按 2026-09-19 线上实测，373 节点）**：

| 节点类型 | 数量 | 迁移动作 | 结果 |
|---|---|---|---|
| 有 ≥1 个页面（含多文件） | **237**（234 单文件 + 3 多文件） | 回填 `primary_html_file` = 当时的 `html_file` | 显示页不变 |
| 零页面 | 136 | 不动（字段为 `null`） | 首次写页面时冻结 |
| 多文件 | 3 | 见附录 A 逐节点预期 | **零翻转** |

> **为什么单文件节点也要回填**（而不是只迁多文件节点省字节）：不回填的节点仍是"未绑定"，一旦 agent 给它加第二个页面，派生规则又会自作主张 ⇒ 旧 bug 复活。**绑定的价值恰恰在"只有一个页面时先把绑定钉死"**。这是 A 案的核心收益，不要为了少改 234 个文件而放弃。

**幂等性**：回填条件是 `primary_html_file == null && 磁盘存在 html 文件`。已绑定节点不重算（即使磁盘后来多了文件）；二次升级运行是 no-op。版本推进由 `readDataVersion` + `_version` 决定，`upgradeUserData` 本身应保持可重入。

**失败/半迁移**：若回填前进程崩溃，node.json 已是 `_version=14` 但字段为 `null` ⇒ **不是坏数据**（读侧回落派生 = 旧行为），但二次升级不会补填。缓解：把"写盘（v14）+ 回填"放在同一次 `upgradeUserData` 的同一节点循环内、写完立刻回填；并在 `readFullMap` 里对"`_version>=14 && 有页面 && 字段为 null`"记一条 `logWarn`（把半迁移状态变成**可搜索**的，而不是静默默认）。

**旧包导入路径**（`_version <= 13`）：
1. `packZip` 原样拷贝 node.json ⇒ 包内无字段（事实 5）⇒ **`CURRENT_FORMAT_VERSION` 不 bump**。
2. 导入 → `upgradeNodeDataToCurrent` 链把节点升到 14（纯 migrator no-op，字段仍缺）。
3. `forkSubtree` 写盘后回填 ⇒ 显示页 = **导入瞬间的派生结果**，即导入前拥有者的显示页（前提：导入不改名、不丢文件）。
4. 若导入过滤掉了某些 HTML（如 `science-stevenson-replace-sun-intro` 的 `stevenson-replace-sun.html.html` 被页面路由 `ROOT_FILE_NAME_REGEX` 拒绝）⇒ 回填后仍可能失效？**不会**：回填用的是**落盘后**的磁盘列表，被过滤的文件根本不在列表里；但如果**未来**某次导出/导入丢掉了已绑定的文件，读侧必须以"失效绑定 ⇒ 回落派生 + logWarn"收场，**不得抛错**（否则用户打不开节点）。

**线上/存量逐节点预期**：见附录 A。

---

## 7. 测试用例清单

命名遵循项目约定（bug 复现用 `BUG:` 前缀，修好后改成期望行为并去掉前缀）。新测试文件默认落 **smoke-slow**（事实 8），**本设计不改 `scripts/smoke.manifest.json`**；如需进 smoke 另议。

| # | 测试文件 | `it(...)` 名称 | 断言要点 |
|---|---|---|---|
| 1 | `packages/shared/src/schemas/map.test.ts` | `it("CURRENT_DATA_VERSION === 14 且 SUPPORTED_DATA_VERSIONS 为 [1..14]")` | 硬锁两处（现 `:157-163`） |
| 2 | 同上 | `it("resolveNodeSchema(13) 解析后不含 primary_html_file；resolveNodeSchema(14) 默认 null")` | 版本化映射生效；老版本不被注入新字段 |
| 3 | `packages/backend/src/services/data-migrators.test.ts` | `it("v13 → v14：有页面节点的 primary_html_file 冻结为迁移前的派生主文件")` | 多文件节点取 `{nodeId}.html` 优先；显式落盘 |
| 4 | 同上 | `it("v13 → v14：零页面节点 primary_html_file 为 null")` | 不凭空造绑定 |
| 5 | 同上 | `it("v13 → v14：二次运行幂等（node.json 字节不变）")` | 读文件 bytes 比对 |
| 6 | 同上（`:1756/1759/1762`） | 现有版本锁用例 | 13 → 14 同步（事实 7） |
| 7 | `packages/backend/src/services/map-service-html-binding.test.ts` | `it("readFullMap：html_file 优先取 primary_html_file，即使磁盘上存在排序更靠前的文件")` | 字段 > 派生 |
| 8 | 同上 | `it("primary_html_file 指向不存在的文件时回落 pickPrimaryHtmlFile 且 logWarn")` | 失效绑定不抛错；日志可搜索 |
| 9 | 同上 | `it("迁移后显示页不变：迁移前后 html_file 相等（BUG: 绑定漂移回归）")` | 对 fixture 里每个多文件节点逐节点断言 before/after 相等 |
| 10 | 同上 | `it("未绑定节点新增第二个文件时按派生规则冻结为写后主文件（与旧行为等价）")` | 首次冻结语义 |
| 11 | `packages/backend/src/services/map/html-target.test.ts` | `it("已绑定节点新增排序靠前的文件不构成 bindingChanges")` | 旧 bug 症状消失 |
| 12 | 同上 | `it("allowBindingChange=true 时绑定改为本次写入的文件")` | `switch_display_page` 落盘 |
| 13 | `packages/backend/src/agents/guard.test.ts` | `it("已绑定节点写排序靠前的新文件：guard 放行（绑定未变）")` | 判定式改用字段（现有 `:704` 附近需重写方向） |
| 14 | 同上 | `it("未声明 switch_display_page 但绑定将变化 → 拒绝；显式声明 → 放行")` | 唯一改绑开关 |
| 15 | `packages/backend/src/agents/tools.test.ts` | `it("update_node 写盘后 primary_html_file 与回执所示页面一致")` | 现有 `:739 / :761` 两用例按新语义重写 |
| 16 | `packages/backend/src/routes/history-preview-real.test.ts` | `it("历史预览 html_file = 绑定值（字段优先于派生）")` | 口径与主显示页一致（现 C-2 用例扩展） |
| 17 | `packages/backend/src/services/cross-func-v1-old-version-import-conflict.test.ts` 或同目录 round-trip 用例 | `it("导入 v13 旧包：显示页与包内派生结果一致，且导入后 node.json 被回填 primary_html_file")` | 旧包兼容 + `forkSubtree` 回填 |
| 18 | 同上 | `it("导出→导入 round-trip 后 primary_html_file 与 html_files 均不变")` | 导出一致性 |

**真实 LLM 用例**：

- **P0-a / P0-b / P1（代码-only 版本）不需要**：不改任何工具 `inputSchema`、不改 `systemPrompt`、不改 `guardConfig`/`loopBreakerConfig` ⇒ `computePromptHash`（`test-cases/_runner/recording-model.ts:207-219`）输入不变（事实 4）。
- ⚠️ **若 P1 顺带更新 agent 侧文案**（`agents/skills/html-authoring/definition.ts:116` 的"节点显示哪一页由「{nodeId}.html 优先，否则文件名排序第一」决定"在当前语义下已失真），按项目规范属于"调整工具描述/改 system prompt" ⇒ **必须新增/更新 `src/test-real/` 用例**（建议 `test-real/94-binding-explicit-update.test.ts`，复用 `runRealCase`，断言:①不传 `html_filename` 时改写的是绑定页；②新增页面后 `primary_html_file` 不变；③显式 `switch_display_page=true` 才改绑）。**录制要求**：`npm run test:real:record`；因 leftovers §1 已有约 55 份旧 hash 录制欠账，**建议把这条的录制并入那次全量重录**（`--test-concurrency=1`，约 1.5h，收口判据 `skipped=0`），不要单独录两遍。
- **规避选项**：P1 只动代码、把 skill 文案与 real 用例推迟到 P2 ⇒ P1 的录制影响严格为零。**推荐这条**（P2 本来就与重录绑定）。

---

## 8. 验证命令

**本地（Windows，必须 v20.19.1；PATH 上的 node 是 v22，不合规）**：

```powershell
$n20 = "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe"
& $n20 --version                                   # 必须打印 v20.19.1
cd D:\work_dir\knowledge_map

# 改了 shared schema ⇒ 必须先编译 shared（否则 backend/frontend 引用旧 dist）
npm run build -w @knowledge-world/shared
npm run build -w @knowledge-world/backend

& $n20 scripts/test.mjs smoke                      # 开发时快速圈（实测约 3 分钟）
& $n20 scripts/test.mjs smoke-slow                 # 本设计的新用例默认落这里（html-target / map-service-html-binding / data-migrators）
& $n20 scripts/test.mjs pre-commit                 # 提交前全量 mock（实测约 9 分钟）

# 单文件跑（按需）
cd packages/backend
& $n20 --test src/services/data-migrators.test.ts src/services/map-service-html-binding.test.ts
```

**DEV 环境（改完后端必须重启才生效）**：

```bash
bash scripts/restart.sh                            # 项目根执行（Windows CMD：scripts\restart.bat）
curl http://localhost:3001/api/health              # 期望存活
curl "http://localhost:3001/api/debug/process?token=test123"   # 确认 cwd / dataDir / Node 版本
```

**线上只读核对（不得写盘、不得改数据）**：

```bash
# 1) 迁移基线快照（迁移前必须先存，迁移后逐节点比对 html_file）
curl -s http://180.76.60.240:5173/api/map/default -o /tmp/map-before.json

# 2) 多文件节点清单（本设计附录 A 即用此命令产出；PowerShell 下建议写成临时 .cjs 再跑，
#    直接 node -e 会被 PowerShell 吃掉双引号）
#    node filter.cjs：
#      const m=JSON.parse(fs.readFileSync(process.env.TEMP+"/map-default.json","utf8"));
#      for (const [id,n] of Object.entries(m.nodes||{})) if ((n.html_files||[]).length>1) console.log(id, n.html_file, n.html_files);
& "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe" filter.cjs

# 3) 迁移后：断言"显示页不变"
#    对 /tmp/map-before.json 与 map-after.json 的每个节点断言 html_file 相等，多文件节点单独打印
```

---

## 9. 风险与回滚 + 分期实施计划

### 9.1 风险与回滚

| 风险 | 影响 | 缓解 / 回滚 |
|---|---|---|
| **数据版本递增是单向门** | 回滚 P0-a 的代码后，老代码读到 `_version=14` 不在 `SUPPORTED_DATA_VERSIONS` ⇒ 升级/读取异常 | 回滚必须配套数据降级：删除各 `node.json` 的 `primary_html_file` 并把 `_version` 改回 13（可脚本化，按 node 目录遍历）；或**只回滚 P1，保留 P0**（字段可空 ⇒ 旧代码能忽略它，但版本号仍需处理，**待确认** `readNode` 对未知版本的容错行为） |
| **纯 migrator 无 fs，补填漏做** | 迁移后全部节点为未绑定 ⇒ A 案收益归零 | 事实 6 是硬约束：回填只在 `upgradeUserData` / `forkSubtree` 写盘后执行；升级测试 #3/#9 直接锁这一条 |
| **半迁移（v14 + null）** | 读侧回落 ⇒ 显示正常，但绑定没冻结 | 写盘与回填同循环执行；`readFullMap` 对 `v>=14 && 有页面 && null` 记 `logWarn` |
| **失效绑定（字段指向已被删除/过滤的文件）** | 节点打不开 | 读侧一律"回落派生 + logWarn"，**不得抛错**；测试 #8 锁 |
| **导入过滤文件名** | 绑定值可能指向包内不存在文件 | 回填发生在**落盘之后**（用磁盘实际列表），且读侧兜底 |
| **读时写盘** | 锁竞争 / 只读场景写失败 | 明确禁止：`readFullMap` / `get_node` 只读；自愈只在写路径（`addHtmlFiles`）与迁移路径 |
| **多套口径未全部收口** | "搜到 A 页、点开 B 页"（leftovers §6） | §4.2 已列 `page-gen-spec.ts:234` / `history-routes.ts:173-175` / `content-search-service.ts:139-140`；建议 P1 一并收口，否则残留不一致 |
| **前端缓存旧 `html_file`** | 用户仍看旧页 | API 契约不变，前端无需改；提示"从地图重新打开节点"（旧 Tab 不自愈，同名老问题） |
| **回填导致 node.json 大面积改动** | 237 个文件写入、git 数据仓库噪音 | 只在升级时写一次；值 = 当时显示页 ⇒ 语义无变化，可接受；**不做**批量清理孤儿页（§12.9） |

### 9.2 分期实施计划（每期一个可独立提交的 commit）

| 期 | commit 建议 | 内容 | 可独立提交? | 录制 | 可以不做? |
|---|---|---|---|---|---|
| **P0-a** | `feat(schema): node.json 新增 primary_html_file（数据版本 13→14，读侧字段优先+缺失回落）` | §4.1 全部 + `html-files.ts` 新增 `pickBoundOrDerivedPrimary` + `map-service.readFullMap` 读侧 + `pure.ts` no-op migrator + `data-migrators.test.ts`/`map.test.ts` 版本锁 + 测试 #1/#2/#7/#8 | ✅（行为零变化） | 不失效 | 否（后续期的前置） |
| **P0-b** | `feat(migration): 存量回填 primary_html_file（迁移即冻结现状，幂等）` | `data-migrators.upgradeUserData` 写盘后回填 + `share-service.forkSubtree` 回填 + helper + 测试 #3/#4/#5/#9/#17/#18 | ✅ | 不失效 | 否（否则 A 案无收益） |
| **P1** | `fix(map): 绑定以 primary_html_file 为准，写侧只由 switch_display_page 改绑` | `addNode`/`addHtmlFiles` 写侧维护 + `html-target.ts` + `guard.ts` 判定式 + `map-tools.ts` 回执 + `html-archive.ts` + 口径收口（`page-gen-spec.ts:234` / `history-routes.ts:173-175` / 可选 `content-search-service.ts`）+ 测试 #10–#16 | ✅（行为收紧，需 review） | 不新增失效（**前提：本 commit 不动 skill 文案与 `inputSchema`**） | 否（这是"消除漂移"的实质修复） |
| **P2** | `feat(agent): ...` + `docs(skill): 绑定语义更新` | ① `html-authoring/definition.ts:116` 文案 + 新增 real 用例 `94-*`；② 可选给工具加显式参数（**改 `inputSchema` ⇒ 触发重录**）；③ 前端"该节点共 N 页"展示（可选）；④ 线上 3 个多文件节点的孤儿页清理（**需用户确认**，见附录 A） | ✅ | ⚠️ **必须与那次全量重录合并**（leftovers §1，约 1.5h，判据 `skipped=0`） | **可以不做**（P0-a/P0-b/P1 已解决 bug 根因；P2 是体验/整洁度） |

**建议**：P0-a 与 P0-b **分成两个 commit**（P0-a 可先落地观察一版，回滚面更小），但允许合并成一次提交（两者都零行为变化）。

---

## 附录 A：线上实测表（2026-09-19，只读）

命令：`curl -s http://180.76.60.240:5173/api/map/default` → 过滤 `html_files.length > 1`。
结果：`_version=13`、`migration_failed=false`、`总节点 373`（单文件 234 / 零文件 136 / 多文件 **3**）。

> ⚠️ 表中 `html_files` 的顺序是 **`readFullMap` 用磁盘字母序覆盖后的顺序**（事实 1），**不是** `node.json` 的写入顺序 —— 因此 B 案不能拿它当"绑定"用。
> 文件大小取自 leftovers §4 的实测值（API 不返回 size）。

| 节点 | `html_files`（API 顺序） | 当前 `html_file`（= 显示页） | A 案迁移后预期 | B 案预期（`html_files[0]`） | C 案预期（`[0]` 优先，取消规范名特权） |
|---|---|---|---|---|---|
| `math-cube-nets-threethree-demo` | `math-cube-nets-33-demo.html`(30103B)、`math-cube-nets-threethree-demo.html`(35597B) | `math-cube-nets-threethree-demo.html` | **不变**（冻结为规范名） | **待确认**（取决于 node.json 写入顺序；若 `[0]`=`33-demo` 则**翻转**） | **翻转**为 `math-cube-nets-33-demo.html`（事实 3） |
| `general-learn-shortcut` | `general-learn-shortcut.html`(33258B)、`learn-shortcut.html`(29090B) | `general-learn-shortcut.html` | **不变** | 待确认（顺序未反查） | **不变**（`[0]` 恰为规范名） |
| `science-stevenson-replace-sun-intro` | `stevenson-replace-sun.html`(50179B)、`stevenson-replace-sun.html.html`(50189B) | `stevenson-replace-sun.html` | **不变** | 待确认 | **不变**（`[0]` 即当前显示页） |
| `money-management` | `["money-management.html"]` | `money-management.html` | 不变（回填单文件） | 不变 | 不变 |
| `analogy-thinking` | `["analogy-thinking.html"]` | `analogy-thinking.html` | 不变（回填单文件） | 不变 | 不变 |
| `general-learn-decompose` | `["general-learn-decompose.html"]` | `general-learn-decompose.html` | 不变（回填单文件） | 不变 | 不变 |
| 其余 234 单文件 + 136 零文件 | — | — | 单文件回填（显示页不变）；零文件留 `null` | 不变 | 不变 |

**结论**：A 案在线上**零翻转**；C 案**至少翻转 1 个**；B 案结果**不可先验预测**（需要先拿到线上 `node.json` 的 `html_files` 原始顺序 —— 该信息当前不被任何只读 API 暴露，标记**待确认**）。

**P2 清理建议（需用户确认，不在本设计范围）**：`math-cube-nets-33-demo.html`（同 `<title>`，非显示页 → 疑似导入期旧副本）、`learn-shortcut.html`（同上）、`stevenson-replace-sun.html.html`（双后缀 bug 产物，路由本就拒绝 ⇒ 建议删除并在 `html_files` 摘引用）。`general-learn-decompose` 已在 `d043615` 清理完成。

## 附录 B：待确认清单

1. 线上 `node.json` 的 `html_files` **原始写入顺序**（B 案必需；当前无只读 API 暴露，需登机读取）。
2. `switch_display_page=true` 但本次未写任何文件 ⇒ 拒绝还是 no-op。
3. 节点复制/移动（`map-service.ts:534 / 696`）是否重写 `html_files`；若是，绑定字段如何随复制派生。
4. 回滚老代码时 `readNode` 对未知 `_version=14` 的容错行为（决定"能否只回滚代码不回滚数据"）。
5. `content-search-service.ts:139-140` vs `NodeSearch.tsx:253` 的口径不一致是否纳入 P1 范围。
6. `KnowledgeNodeV13Schema` 快照是否必须（字段可空 ⇒ 技术上可不加，但硬规范要求版本化映射；本设计按"加"设计）。
7. P2 的工具参数形状（是否需要新增显式参数，还是继续复用 `switch_display_page`）。

---

## 附录 C：A 案下的写路径责任矩阵（对齐 bug md §10.2 的 9 条写路径）

所有 `node.json` 变更最终都经过 `MapService.writeNode()`（`map-service.ts:240`，唯一写入口）。A 案**不改变这一点**：绑定字段只是 node.json 里的一个新 key，谁写 node.json 谁就有机会维护它。逐路径定责：

| # | 路径（bug md §10.2） | 位置 | A 案下 `primary_html_file` 由谁写 | 说明 |
|---|---|---|---|---|
| 1 | `create_node` | `map-tools.ts:129` | `addNode` ⇒ `null` | 新节点无页面 |
| 2 | **`update_node`**（本次事故路径） | `map-tools.ts:633 / 671` → `map-service.ts:408-454` | `addHtmlFiles` 按 §3.3：未绑定⇒冻结；已绑定⇒不动；`switch_display_page=true`⇒改为本次写入文件 | 漂移在构造上消失 |
| 3 | `edit_html` | `html-tools.ts:496` → `addHtmlFile` | 同名原地更新 ⇒ 绑定不变（写盘后字段保持） | 需断言"编辑不改绑定" |
| 4 | `merge_nodes` | `map-tools.ts:788-800`（`html_files = await findHtmlFiles(mergedDir)` 全量重扫） | ⚠️ **必须显式设**：合并后绑定 = 合并出的整合页（或源节点绑定页的复制品），**不得**留给"重扫后的派生" | 全量重扫是旧设计里最容易再次引入漂移的一处；P1 必须覆盖（用例 #15 扩展一条 merge 断言） |
| 5 | `add_intermediate_node` | `map-tools.ts:913` | `null`（`[]` 起步） | 无页面 |
| 6 | **ZIP / 分享导入** | `share-service.ts:327-334` + `forkSubtree:283` | 落盘后回填 helper | 旧包无字段 ⇒ 冻结为导入瞬间的派生结果 |
| 7 | 单页导入路由 | `page-import-routes.ts:67` + `addHtmlFile` | `addHtmlFiles` 首次冻结（限定空节点） | 无旧页，等价 |
| 8 | 学习摸底卷自动建页 | `learning-tools.ts:572-587` | `addHtmlFiles` 首次冻结 | 新节点 |
| 9 | 测试框架 | `test-cases/_runner/run-case.ts:198` | 同 `addHtmlFiles` | 仅测试 |

**只读推导路径（不得落盘）**：`map-service.ts:295-332`（`readFullMap`）、`html-files.ts:45-50`（`findPrimaryHtmlFile` 默认参数）、`history-routes.ts:152-175`（历史预览虚拟树）。A 案要求这三处**只改取值函数**（`pickBoundOrDerivedPrimary`），**不得**在其中补写字段。

## 附录 D：commit 级验收 checklist

**P0-a**
- [ ] `CURRENT_DATA_VERSION === 14`、`SUPPORTED_DATA_VERSIONS` 含 14（两处硬锁同步）
- [ ] `resolveNodeSchema(13)` 返回快照 schema；`resolveNodeSchema(14)` 默认 `null`
- [ ] `pure.ts` 的 `upgradeNodeV13toV14` 是 no-op 且已注册
- [ ] 测试 #1/#2/#7/#8 绿灯；`smoke` 全绿
- [ ] 无任何工具 `inputSchema` / `systemPrompt` 变化（git diff 里 `tools-schemas.ts`、`skills/**/definition.ts` 未被触碰）

**P0-b**
- [ ] `upgradeUserData` 写盘后回填；`forkSubtree` 写盘后回填
- [ ] 测试 #3/#4/#5/#9 绿灯；round-trip #17/#18 绿灯
- [ ] 线上影子验证：`map-before.json` vs `map-after.json` 逐节点 `html_file` 全等

**P1**
- [ ] `addHtmlFiles` 三条分支（未绑定/已绑定/显式改绑）各有单测
- [ ] `guard` 判定式改为绑定值比较；旧的"排序靠前即拒绝"用例已改写方向
- [ ] `merge_nodes` 全量重扫路径显式设绑定（附录 C #4）
- [ ] 口径收口：`page-gen-spec.ts:234`、`history-routes.ts:173-175`、`content-search-service.ts:139-140`（若纳入）
- [ ] `smoke` + `pre-commit` 全绿；无 `inputSchema` 变化 ⇒ 录制未新增失效

**P2（可不做）**
- [ ] 若改 `inputSchema` 或 skill 文案：real 用例已录 + 与全量重录合并（`skipped=0`）
- [ ] 线上 3 个多文件节点的孤儿页清理已获用户确认（删除不可逆）

## 附录 E：与既有决策的边界（对齐 bug md §12.9）

- ❌ 不改回"一节点最多一个 HTML"（多页是新设计，§2.7）——A 案明确支持多页，只是把"默认看哪一页"钉死。
- ❌ 不删 `viz/` legacy 路由（`pages.ts:64-74`）。
- ❌ 不批量清理历史文件（孤儿页清理只在 P2 且需用户逐个确认）。
- ✅ 但**要** bump `CURRENT_DATA_VERSION` 并写 migrator —— §12.9 原本写的是"本次（bug 修复）不做"，本文是"另立任务"（leftovers §5），两者不冲突。
- ✅ **要**修 `readFullMap` 的**读侧取值**（`html_file` 改为字段优先），但**不修** `html_files` 的磁盘排序覆盖 —— 后者只在采纳 §6.5 方案 B 时才必需（§12.9 的"除非采纳方案 B"）。
