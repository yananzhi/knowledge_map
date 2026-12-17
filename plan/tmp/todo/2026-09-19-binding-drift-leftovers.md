# 绑定漂移修复 —— 遗留项（2026-09-19）

> 本次实施的对象是 [`plan/bug追踪/bug-update_node-隐式新建页面导致绑定漂移.md`](../bug追踪/bug-update_node-隐式新建页面导致绑定漂移.md) 的 §12 实施计划。
> 本文件只列**本次没有做完 / 需要他人拍板**的事项，按优先级排序。
> 已完成的阶段与证据见 bug md 的 §12 与本次提交的测试用例。

---

## 1. 【需排期·阻塞 CI 语义】全量重录：录制已被 `prompt_hash` 判失效

- **改了什么**：阶段 5 动了 `skills/html-authoring/definition.ts`（新增 `### 更新已有页面`）、
  `tools-schemas.ts` 的 `html_filename` 描述，并**新增了两个工具参数**
  （`update_node.switch_display_page`、`merge_nodes.keep_pages`）。
- **判定机制（已实测核对，勿凭印象）**：
  `test-cases/_runner/recording-model.ts:207-219` 的 `computePromptHash` 输入是
  `{ systemPrompt, tools: [{ name, schema: inputSchema }], guardConfig, loopBreakerConfig }`
  ⇒ **工具 inputSchema 进 hash**（工具 description 不进，skill instructions 也不进）。
- **后果（硬失效，不是"语义陈旧"）**：
  `recorded-responses.json` 里的 `prompt_hash` 与当前装配**不再匹配**：
  - `only-cached` 模式 → 这些用例被判 **skip**（实测：`88-html-authoring-edit-style` 的
    recorded `sha256:3a804499…` vs current `sha256:ddd1e028…`，`match:false`）；
  - `mixed-cache-test` 模式 → **打真机并覆盖录制**；
  - mock 套件（`npm test` / `smoke` / `pre-commit`）**不受影响**（mock 路径不读录制）。
- 现有 `recorded-responses.json` 共 **65 份**（其中"真·录制消费者"61 份，见
  `2026-09-19-m13-leftover-todos.md` 的账目），新增用例 `93-update-node-binding-preserve` 当时也还没录。
- **本次抽样重录（2026-09-19 下午，用户要求"随机挑十个、不做全量"）**：
  抽了 **7 个随机 + 3 个改动路径用例**（随机：`14-add-geometry-summary` / `02-create-fraction-node` /
  `20-learn-essay` / `59-animation-completion` / `v3b-rerun` / `07-create-vocabulary-node` /
  `84-language-mixed-review`；定向：`93-update-node-binding-preserve`(新) / `11-add-fraction-page` /
  `88-html-authoring-edit-style`）。已排除 M13 记录在案的抖动/长用例（19 / 82 / m6 / 41-long）。
  - 结果：**10/10 最终通过**；其中 **9 份生成了当前 hash 的录制**（`prompt_hash = sha256:e482871f…`，
    `llm_model = muse-spark-1.3-contributor`），并用 `only-cached` **复验 0-token 回放全绿**；
    另 1 个（`v3b-rerun`）是**直连真机的用例、不走录制机制**（不用 `runRealCase`，故无录制文件）。
  - `20-learn-essay` 有一次"模型规划了但当轮没建节点"的方差流被写进录制（回放恒红），
    已重录修好（重录+回放均绿）。**这类"录制把一次方差固化成断言失败"的坑值得写进 harness 笔记。**
  - ⚠️ **剩余约 55 份录制仍是旧 hash**（当前装配下 `only-cached` 会 skip、`mixed-cache-test` 会打真机）。
    **全量串行重录仍未完成**（`--test-concurrency=1`，约 1.5h），`skipped=0` 仍是收口判据。
- **建议**：全量重录与 M13 遗留的 T11（条件段搬迁）+ T12（录制基线改调 `buildSystemPrompt`）**合并成一次**，
  否则要录三遍。
- **顺带重 bake 的字节锁**（都属"有意的字节变更"，已在文件注释里写明理由；M3 之后又 bake 了一次）：
  `tools/skill-assembly-order.test.ts` 的 `GOLDEN_TRIPLES`（S0–S9）、
  `skills/skill-assembly-canary.test.ts` 的 `GOLDEN`（batch/learning/recap）、
  `agents/guided-learning-hash.test.ts` 的两条基线（当前 run1 `e482871f…`、run2-learning `e266bb92…`）、
  以及 `plan/tmp/m9-order-triples.json` 与 `plan/tmp/m9-canary-*.json` 三份证据 dump。
  canary 的 `perStepSystemHashes` **逐项未变**（只 toolsHash 变），且与 order 锁仍交叉自洽
  （batch==S5、learning==S3、recap==S0/S7、首步==S1/S4）。

## 2. ✅ M3 已落地（2026-09-19，用户口头批准"可以改代码"）

- `merge_nodes` = **纯结构整理**：不再接受 `html` / `html_filename`（旧形状**显式报错**并指路
  `combine_pages`，不静默忽略）；源页合计 ≥2 时仍要求 `keep_pages: true` 表态（guard 保留）。
- `combine_pages` = **内容整合**（新工具，BASE 工具集 20 → 21）：`html` 必填，
  把各源页内容整合成**一页** `{merged_node_id}.html`，源节点移入回收站（可恢复）。
  与 `merge_nodes` 共用 `tools/map-merge.ts` 的骨架（校验/建节点/收尾），避免两条路径漂移。
- 带来的锁变更（已同步）：`tool-order-snapshot` / `skill-assembly-order` / `skill-assembly-canary`
  / `guided-learning-hash` 的 BASE 列表与三元组金标、`html-authoring-slot` 的 21 件锁、
  `skill-assembly-write-guard` 的 33/25 件锁、`skill-author-flow` 的 24 件锁、
  `plan/tmp/m9-*.json` 证据 dump。
- **仍然待定的子项**：是否把 `combine_pages` **扩展成"节点内多页合一"**（参数变成
  `node_id` + `html`，把一个节点现有的 N 页合成一页）—— 路线 B 清理 §13.7 那两个节点时会用到；
  当前它只覆盖"合并多个兄弟节点"这一种形状。见 §3。
- ✅ **已实现（2026-09-21，B-2）**：`combine_pages` 形状②（`node_id + html`，写 `{node_id}.html` +
  旧页归档，TDD 5 用例 `map-tools-combine-in-node.test.ts`）；order/canary/hash 金标已重 bake。
  §13.7 两节点的内容合并执行待线上数据操作（另约时间）。

## 3. 【待拍板】§13.7：两个合并节点怎么处置

只读核对（2026-09-19，线上 `data/default`）：

| 节点 | 页面 | 用户看到的 | 事实 |
|---|---|---|---|
| `analogy-thinking` | `analogical-reasoning.html`(29634B, title 举一反三的能力) / `transfer-thinking.html`(27561B, title 举一反三（类比迁移）) | `analogical-reasoning.html` | 节点 label 与显示页标题**对不上**（label=第二页标题） |
| `money-management` | `financial-literacy.html`(37660B, title 财商素养) / `financial-management.html`(26104B, title 财务管理能力) | `financial-literacy.html` | 均非规范名 ⇒ 绑定靠**字母序**，最脆弱形态 |

- **路线 A（un-merge）**：恢复 `_trash` 里的 4 个源节点、删掉 2 个合并节点（回退整理成果）。
- **路线 B（补做内容合并，文档推荐）**：让 agent 把两页整合成 `{merged_node_id}.html`，再删旧页。
- 两条路线都需要用户确认（涉及删除）。
- **路线 B 的两种执行手段**（需要选一个）：
  1. **用现成工具**：`update_node(html=<整合正文>, switch_display_page=true)` 把整合内容写成
     `analogy-thinking.html`（规范名 ⇒ 成为显示页），旧的两页留在磁盘上变孤儿，
     再**手工**（SSH，按 §4 的流程）删旧页。
  2. **扩展 `combine_pages` 成"节点内多页合一"**：新增一个参数形状（`node_id` + `html`，
     不带 node_ids），一次调用完成"写整合页 + 把旧页归档/删除"。**要改工具 schema（又一次录制 hash 变化）**。

## 4. 【待用户确认】§12.8 存量多页节点：删除清单

> ✅ 原则：**不批量删**。删除不可逆，每一步都要用户点头；旧分享链接会 404（若要保住链接，需另做 §12.7 的归档方案）。

只读核对结果与建议（**均未执行**）：

| 节点 | 文件 | 判定 | 建议 |
|---|---|---|---|
| `general-learn-decompose` | 仅 `general-learn-decompose.html` | 孤儿页已于 2026-09-19 清理（`d043615`） | ✅ 无需处理 |
| `general-learn-shortcut` | `general-learn-shortcut.html`(33258B, 规范名，**显示页**) / `learn-shortcut.html`(29090B) | 两页 `<title>` 完全相同（第二章 学习有没有捷径）⇒ 非显示页是导入期旧副本 | 建议删 `learn-shortcut.html`（**待确认**） |
| `math-cube-nets-threethree-demo` | `math-cube-nets-33-demo.html`(30103B) / `math-cube-nets-threethree-demo.html`(35597B, 规范名，**显示页**) | 同标题；规范名存在 ⇒ 显示页就是规范名（文档 §12.8 的"需实测"已实测） | 建议删 `math-cube-nets-33-demo.html`（**待确认**） |
| `science-stevenson-replace-sun-intro` | `stevenson-replace-sun.html`(50179B, **显示页**) / `stevenson-replace-sun.html.html`(50189B) | 双后缀属**另一个已知 bug**（`plan/tmp/2026-07-03-html-filename-double-suffix-bug.md`）；该名字含两个点，页面路由 `ROOT_FILE_NAME_REGEX` 拒绝 ⇒ **本来就打不开** | 建议删除并在 `html_files` 摘掉引用（**待确认**） |
| `money-management` / `analogy-thinking` | 见 §3 | 合并产物，不是孤儿 | 走 §3 的路线 A/B |

## 5. 【另立任务】§6.5 把"绑定"显式化（数据格式变更）

- 现在仍是"派生 + 命名约定"。要变成显式字段（`primary_html_file`）或 `html_files[0]` 即绑定页，
  需要 `CURRENT_DATA_VERSION` + migrator + 版本化 schema 映射 + 升级测试；
  若选 `html_files[0]`，还必须先修 `readFullMap` 用磁盘排序覆盖 node.json 顺序的问题。
- **本次刻意不做**（§12.9 明确不做）。

## 6. 【可选】§12.7 的归档方案与 §2.8-A 的搜索体验 bug

- 归档：把"保留旧文件"从平级多页共存改成 `nodes/{id}/archive/` + 页面路由 fallback，
  让 `html_files` 回归一节点一页。**本次只做了数据层不变量，未做归档。**
- 内容搜索"搜到 A 页、点开的是 B 页"（`content-search-service.ts:139-140` vs `NodeSearch.tsx:253`）仍然存在。

## 8. 【线上数据】归档已执行 + 两处遗留

**已执行（2026-09-19，提交 `c61ba75`）**：3 个多文件节点的多余页面已移入各自的 `nodes/{id}/archive/`
（`general-learn-shortcut/learn-shortcut.html`、`math-cube-nets-threethree-demo/math-cube-nets-33-demo.html`、
`science-stevenson-replace-sun-intro/stevenson-replace-sun.html.html`）；快照 tag `pre-archive-orphans-20260919`
（@ `e82876b`）+ 备份 `/root/backups/kw-archive-orphans-20260919-162953.tgz`（122M）；
暂存自证 9 条、非目标脏条目逐条未变、API 三个节点各剩 1 页且显示页未变。

⚠️ **必须知情的后果**：线上跑的是 `308aa63`（**没有** C1 的 archive fallback）⇒ 现在
`/api/pages/default/general-learn-shortcut/learn-shortcut.html` 与 `…/math-cube-nets-33-demo.html`
返回 **404**（双点文件名那个本来就 400）。**部署含 `routes/pages.ts` archive fallback 的新代码后，这两条老 URL 会恢复 200**。
（缓解事实：归档前已确认整个 `nodes` 树里**没有任何 href/src** 指向这三个被归档页面——它们是同标题孤儿副本。）

**另一处同类悬挂引用（未动，待你决定）**：全库扫描发现 `science` 的 `children` 里仍挂着
`school-doesnt-teach`（该节点已于 2026-09-18T05:26:25 进回收站；现役同标签节点是 `school-cleanup-result`）。
两种清法：① 直接删掉这条悬挂 children（最保守）；② 改成指向现役的 `school-cleanup-result`（改变结构，需你确认是否符合当初整理意图）。
`school-cleanup-result` 自己的两条悬挂 children 已按你点名清空（提交 `0f8cb54`）。

## 9. 【harness 观察】本次踩到的两个测试基建坑（建议写进 M13 遗留的同名清单）

1. **"方差流被写进录制"**：真机用例的录制写入只由 `runCase` 内部（case.json 的 `expected`）把关，
   **测试文件自己的断言失败不会阻止写盘**。`20-learn-essay` 就是这样把一次"模型规划了但当轮没建节点"
   的方差流固化成录制 ⇒ 之后 `only-cached` 回放**恒红**（不是 skip）。
   建议：`runCase` 支持"断言失败则不覆盖已有录制"，或至少在录制里带上 `test_passed` 标记。
2. **pre-commit 并发下 frontend 偶发红**：本次 pre-commit 跑了两遍，第一遍 frontend
   `1 failed / 983 passed`（96 文件中 1 个失败），第二遍与单独跑都全绿
   ⇒ 属并发负载下的抖动（与 M13 记录的 19/82 同类）。**判据：单独跑绿 + 复跑绿即可放行**，
   但值得单独排查一次（另立任务）。

---

## 附：本次刻意偏离文档的实现决定（都已在代码注释里写明）

1. **`merge_nodes` 的 `html` 缺省文件名不套用"复用当前主文件"**（文档 §12.3 曾要求统一走
   `resolveHtmlWriteTarget`）。原因：合并节点的目录里刚刚复制进各源页，
   "复用主文件"会把**某个源页覆盖掉**。所以这里保持缺省 = `{merged_node_id}.html`，
   并显式声明 `allowBindingChange`。
2. **新增 `switch_display_page` 参数**（文档没写）。全量判定式下，"显式新增一个会成为显示页的页面"
   这条合法路径需要一个显式声明出入口；否则模型只能靠"猜字母序"绕开拒绝。它与数据层的
   `allowBindingChange`、`merge_nodes` 的 `keep_pages` 是同一套语义。
3. **`share-service` 的 HTML 写入改走 `MapService.addHtmlFiles`**（§11 要求的"收口绕过路径"），
   同时把"目录重扫"换成"显式登记"。
