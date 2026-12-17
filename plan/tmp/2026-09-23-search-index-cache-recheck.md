# 2026-09-23 — 07-11 索引缓存分析文档 vs 代码现状重验

> 对 `plan/tmp/2026-07-11-search-index-cache-analysis.md` 的每个关键断言，用当前代码重新验证。
> 结论：文档当时对的依然对，但**失效基础设施在这期间长好了**，且有一个更便宜的方案可选。

## 一、仍然成立的断言

| 07-11 断言 | 现状 |
|---|---|
| 每次 `search()` 全量重建（`content-search-service.ts:122-196`） | 成立，一字未动（该文件 git 历史只有一个提交 `78fc7fb`） |
| 每次请求 `new` 实例，索引随实例丢弃（`search-routes.ts:16`） | 成立 |
| `edit_html` viz 分支直接 `fse.writeFile`（当时 `tools.ts:2152`） | 仍然存在（现 `agents/tools/html-tools.ts:496`），但 viz/ 文件不在 `html_files` 索引范围内 → **对搜索缓存是 non-issue** |
| `cloneSubtree` 直接 `fse.writeFile` 写 HTML（当时 `map-service.ts:556`） | 仍然存在（现 `map-service.ts:923`），未被收编 |

## 二、已经过时的断言（当时缺口，现已关闭）

| 07-11 当时的缺口 | 现状 |
|---|---|
| `share.ts` import 没调 `bumpRevision` | 已关闭：`forkSubtree` 内部直接 bump（`share-service.ts:378`），且 `map-sync.test.ts:171` 锁定；HTML 写入也已收编为 `addHtmlFiles`（`:342`） |
| `restoreSnapshot` 全量替换无失效信号 | 已关闭：`revertToCommit` 内 bump（`git-state-service.ts:497`） |
| 变更埋点"漏一个就脏" | `map.ts` 7 个 REST 写点全部 bump（addNode/rename-label/status/rename-id/batch-delete/move/clone）；chat turn 结束按 `turnHadWrite` bump（`chat-send-routes.ts:247`）；新增 `page-import-routes.ts:75` 也 bump |
| 双模式各存一份缓存会不一致（§7.5 担忧） | 担忧消失：`ipc-handlers.ts` 已不存在，desktop 模式同样走 backend HTTP（`CONTENT_SEARCH` 只剩 `ipc-channels.ts` 里的常量，无 handler），只有一个服务入口 |
| Agent 工具 6 处写正文 | 收敛为全部走 `addHtmlFile(s)`（`map-tools.ts`、`html-tools.ts:498` 主文件分支、`map-merge.ts:157` 走 `addHtmlFiles`） |

唯一无 bump 的写路径：`data-migrators.upgradeUserData`。但它是启动时 eager 全量升级
（`upgradeAllUsers` 扫用户目录），进程内内存缓存此时为空，无脏读风险。

## 三、方案决策：不用 07-11 推荐的方案 B，改用 mtime 指纹自校验

07-11 推荐 B（routes 层操作级 dirty 标记 + 懒重建，单文档增量 vs 批量全量）。
现阶段选更便宜的方案，理由：

1. **B 的全部前置条件已满足，但 B 仍有先天弱点**：revision 只在 turn 结束/路由边界 bump，
   turn 内写后搜（LLM 工具未来场景）、测试直写（bypass bump）都会脏；且要在多处维护"写→标脏"的
   对应关系，新增写入口就得记得加（07-11 自己说的"漏一个就脏"只是从"索引错"变成了"缓存脏"，风险同构）。
2. **mtime 指纹把校验收敛到服务内部**：`readFullMap`（本来每次都要调，供 breadcrumb 用）→
   列出 `node.json` + html 文件 → stat 取 `(mtimeMs,size)` 拼指纹 → 一致则复用 `MiniSearch` 实例，
   不一致则全量重建。无跨层钩子，对漏网写天然免疫（clone 的直接写照样改变 mtime），
   对测试直写也免疫。`move_node`/改 label 只动 `node.json` → 指纹覆盖 `node.json`，breadcrumb 保持新鲜。
3. **增量 add/remove 暂不做**：重建成本 = 读盘 + 提纯 + `addAll`，900KB 规模秒级以内（07-09 已接受）；
   缓存命中的常见 case（无变更连续搜）已降为"查询"，达到 07-11 的目标；变更 case 的全量重建
   等语料超阈值再优化。KISS。
4. 缓存放 service 层模块级 `Map<dataDir::userId, entry>`（HTTP/未来 IPC 共用），FIFO 上限 50 用户，
   附带 `hits/misses/rebuilds` 计数（测试断言 + 日后 debug 可观测），`clearSearchIndexCache()` 供测试隔离。

## 四、与 09-23 search_content 设计文档的关系

`2026-09-23-search-content-llm-tool-design.md` §4 写的是"MVP 不建缓存"——本决策将其提前：
缓存先做（mtime 方案成本小、零跨层风险），search_content 工具化时直接站在缓存上。
