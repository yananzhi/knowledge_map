# 2026-09-23 — search_content LLM 工具设计

> 状态：**设计阶段**，未进入实现。先回答三个前置问题，再给 MVP 方案。
> 前身文档：[2026-07-09-search-content-plan.md](./2026-07-09-search-content-plan.md)（前端搜索拍板）、
> [2026-07-11-search-index-cache-analysis.md](./2026-07-11-search-index-cache-analysis.md)（索引缓存分析，未落地）。
> 本文不重复它们的结论，只写 LLM 工具化的增量部分。

## Context（为什么做）

`search_nodes` 只查元数据（label/status/tags），`ContentSearchService` 的正文全文检索只给前端用，
LLM 侧跨节点正文是盲区：`recap` 的 instructions 写着"用 search_nodes 找相关页面汇总"，
但内容 mention（如"哪页讲过通分"）`search_nodes` 根本搜不到。补一个只读的 `search_content` 工具，
复用现有 minisearch 底座（2-gram、snippet、breadcrumb），按需加载。

## 一、三个前置问题的回答

### 1.1 「我们是有索引缓存的」—— 纠偏：目前没有缓存

证据链（都可直接看代码）：

- `packages/backend/src/services/content-search-service.ts:122` 每次 `search()` 都走
  "读全图 → 逐文件读 HTML → 提纯 → `new MiniSearch` → `addAll`"（文件头注释亦明示"每次搜索全量重建，查完丢弃"）；
- `packages/backend/src/routes/search-routes.ts:16` 每次请求 `new` 一个新实例，索引随实例丢弃；
- `2026-07-11-search-index-cache-analysis.md` 首行即声明"**状态：分析阶段，尚未进入实现**"——
  它只穷举了修改入口 + 推荐"操作级 dirty + 懒重建"，没有落地代码。

所以 MVP 的索引决策不是"复用缓存"，而是"**要不要新建缓存**"。本设计决定：**MVP 不建缓存**，理由：

1. 正确性免费：重建永远和磁盘一致，无脏索引、无失效信号、无回归面；
2. 规模可接受：实测 ~900KB 纯文本秒级以内，单 turn 调 1-3 次可接受；
3. 先实测再优化：§4 规定测量步骤与建缓存的触发阈值，超阈值才做 Phase1（直接复用 07-11 的结论）。

### 1.2 「索引工具按需加载」—— 同意，方案见 §3

不进 `BASE`（19-20 常驻工具不动，`toolsHash` 零影响），走 Skill 槽位：
新建 `content-search` 槽位，首批只挂到 `recap`（零工具 Skill，加一个槽位即有一个工具，
`BASE` 序快照 `tool-order-snapshot` 不受影响）。`learning` / `batch` 列为 follow-up。

### 1.3 「召回质量预设搜索词探索」—— 同意，方案见 §5

先跑预设查询矩阵（fixture 语料 + 12-16 条查询），结论反过来驱动工具形状：
`mode` 参是否暴露给 LLM、`limit` 取几、snippet 半径是否够、`fuzzy/prefix` 是否要为 LLM 调参。
**实验先行，工具形状随后冻结。**

## 二、工具形状（MVP）

### 2.1 命名与分工

- 新工具名 `search_content`（跨节点正文检索）。与现有两个搜索严格分工，写进 description：
  - `search_nodes`：按元数据找节点（知道名字/状态/标签时用）；
  - `search_content`：按正文内容找页面（只记得内容关键词、不知道节点名时用）；
  - `search_html`：单节点内代码定位（已知道 node_id、修页面时用）。
- 链路指引：`search_content` 定位到 `nodeId` 后，用 `get_node` 读全文/摘要，禁止拿 snippet 当全文引用。

### 2.2 参数（MVP 固定派：少旋钮 = 少误用）

| 参数 | 形状 | 说明 |
|---|---|---|
| `query` | string，必填，非空 | 用户内容关键词原样透传 |
| `mode` | **不暴露**，内部固定 `all` | 前端三 toggle 是给人用的；LLM 易误用枚举。§5 实验若证明 `any` 必需再暴露 |
| `limit` | **不暴露**，内部固定 Top 8 | 防一次性塞 20 条 snippet 撑爆上下文 |

`userId` 不进 args，从 `ToolContext` 取（防 confused deputy，与现有工具一致）。

### 2.3 返回

- `data.matches[] = { nodeId, title, breadcrumb, snippet, htmlFile, score }`（字段与
  `ContentSearchResult` 同形，LLM 凭 `score` 断 relevance，凭 `nodeId` 接 `get_node`）；
- `display` 一句话中文（命中 N 页 + 首命中标题），供 trace/排错；
- `readOnly: true` + `silent: true`（与 `search_nodes` 同形：不进 SSE 卡片、不触发 `mapDirty` 刷新与 `onWriteTool`）；
- 空结果返回成功 + `matches: []` + display 明示"无命中，建议换词或改用 search_nodes"，不抛错；
- 计时：记录单次搜索耗时（进日志，§4 实测的数据源）。

### 2.4 description 草案（实现时冻结，real 录制前定稿）

> 按正文内容跨节点找页面（不知道节点名、只记得内容关键词时用，如"哪页讲过通分"）。
> 只返回标题/面包屑/命中片段定位，不返回全文；定位到 nodeId 后用 get_node 读页。
> 元数据筛选（按名/状态/标签）用 search_nodes，已知节点内找代码用 search_html。

## 三、装配位置（按需加载）

1. 新建 `packages/backend/src/agents/tools/search-tools.ts`，`makeContentSearchTools(ctx)`，
   读 `ctx.userId / ctx.dataDir / ctx.mapService` 构造 `ContentSearchService`（与现有 `makeXxxTools` 同模式，
   不 import 服务层单例，走 `ToolContext` DI，避免 `assembly-table ⇄ tools` 求值环——见 `context.ts` 注释）。
2. `packages/backend/src/agents/skills/tool-slots.ts` 加一行绑定：`"content-search"`。
3. `RECAP_SKILL.toolGroups = ["content-search"]`（recap 现为零工具 Skill，加完即一件）。
   `recap` 的 instructions 追加一段 search→get_node 链路说明。
4. **冻结线**：`recap` 的 manifest `description` 本期不动。manifest 进 run1 system prompt，
   一字改动即全局录制失效；只改 `toolGroups` + instructions 影响面收敛到 recap run2 录制（§7）。

## 四、索引策略（2026-09-23 更新：缓存已实现）

- **已落地**：进程内 mtime 指纹缓存（`content-search-service.ts` 模块级
  `Map<dataDir::userId, {fingerprint, ms}>` + `hits/misses/rebuilds` 计数）。
  命中则只剩查询，未命中则全量重建。详见
  [2026-09-23-search-index-cache-recheck.md](./2026-09-23-search-index-cache-recheck.md)
  （07-11 文档重验：当时缺的 bump 埋点现已全部关闭，但选用了更便宜的 mtime 自校验，
  不用方案 B 的跨层标脏；增量 add/remove 暂不做）。
- **实测阈值保留**：若将来语料下全量重建超预算，再做增量优化。

## 五、召回实验（LLM 友好度，实验先行）

### 5.1 fixture 语料（5-8 节点，复用 `content-search-service.test.ts` 的写法）

覆盖维度：标题命中 vs 仅正文命中、长段落子串、多页同词（排序区分度）、quiz 题干文本、
中英文混排、无关噪音节点（CSS/JS 残留验证提取已剥离）。

### 5.2 预设查询矩阵（12-16 条，每条记预期命中集）

单中文词（分数）/ 双词 AND（分数 运算）/ 整句（分数运算）/ 前缀单字（分）/
typo（粉数）/ 英文词 / 标题词 vs 正文词 / 无结果词。每条输出 TopN + score + 耗时。

### 5.3 LLM 友好评判标准

1. 首命中正确率（核心指标）；
2. 排序确定性（同 query 多次跑序一致）；
3. snippet 定位准（命中词在片段内，前后各 ~30 字上下文可读）；
4. 空结果明确（`[]`，不硬凑）；
5. `all` 固定模式下预设词表现可解释（若 AND 过严导致应命中未命中，即为"暴露 mode 参"的触发条件）。

### 5.4 实验产物

结论写入本文件 §2（冻结 mode/limit/snippet 半径），harness 留作
`content-search-service` 的补充单测（0 token，不进 real 录制）。

### 5.5 实验结论（2026-09-23 已跑，`packages/backend/scripts/eval-search-recall.ts`，7 节点）

- 首命中正确率 14/14：`分数→math-fraction`（标题命中排首）、`通分→2页`、
  `古诗/小数/测验→各1页`，AND 正确排除只含一词的页（`分数 运算` all→3页，decimal 被排除）。
- typo（`粉数`）与无结果词返回 `[]` —— `fuzzy:0.2` 不硬凑，对 LLM 是优点（明确空 > 幻觉引用）。
- `any` 引入纯噪音（`art-animation` 无命中标记混入，score 2.8）；
  `exact` 与 `all` 在预设词下几乎一致。**`mode` 不暴露、内部固定 `all`，§2 冻结成立。**
- snippet 半径 30 全部可读，quiz 题干（`data-q-id`）被索引。**limit=8、snippet 不动、调参不动。**
- 耗时：7 节点重建 18ms / 命中 2-4ms（真实语料待线上观察，计数器 `getSearchIndexCacheStats` 可观测）。

## 六、安全与双模式

- 路径防护：复用 service 内 `validateSafePath` + `isValidUserId`，工具层不拼路径；
- 工具跑在 backend 进程内（与 `transport.ts` HTTP/IPC 适配无关），`search-routes.ts` 与
  Electron `content:search` handler 均不动，天然双模式一致；
- 无新增依赖（minisearch 已在 backend），不碰打包白名单/`asar`、`check-node-modules-consistency` 无影响。

## 七、测试计划

- **mock 单测**（`search-tools.test.ts`）：args 校验失败、空 query、无结果截断、userId 取 ctx
  （args 里传 userId 应被忽略/拒绝）、与 `search_nodes` 分工断言；
- **装配单测**：recap 装配后含 `search_content`、`BASE` 序快照不变、未知槽位仍大声拒绝；
- **召回 harness**（§5，mock 层，0 token）；
- **real LLM 端到端（规范强制，改 agent 行为必须有）**：新 case 用 recap 触发词 +
  必须跨页内容定位的查询（例"总结一下分数部分都学了什么，列出各页要点"），断言
  `search_content` 被调用且最终回顾覆盖各页要点；`record` 生成录制；
- **录制影响面**：仅 recap run2 相关录制需 `refresh`/`record`（manifest 冻结故 run1 全库不受影响）；
  完工跑 `smoke`（改动小）即可，若动了共享层则升 `pre-commit`。
  - 实际（2026-09-23）：全库无既有 real 用例走 recap 链，无需 refresh；新增 `94-recap-search-content`
    已 `record`（real LLM 实走 activate_skill→search_content→get_node→汇总，录制已验证）；
    因改动触及装配表，最终跑 `pre-commit` 全绿。
- **silent 工具可观测性缺口（已确认）**：`search_content` 不发 `tool_call_start/end`，
  `steps[].toolCalls`（由 tool_call_end 派生）与 SSE 均看不见它；94 号用例以
  strict 回放（逐轮工具结果比对，录制含 search_content 的 matches 载荷）+ aiText 接地断言联合锁定。

## 八、验证步骤（实现时执行）

1. §5 实验先跑，结论回填 §2；
2. `npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend` 全量编译；
3. `node scripts/test.mjs smoke` 全绿；
4. `npm run test:real:record` 生成新 case 录制，后续即 0 token 回放；
5. 手动：desktop + server 双模式各跑一次 recap 总结，确认工具链 `search_content → get_node → 汇总`。

## 九、关键文件清单

| 文件 | 动作 |
|---|---|
| `packages/backend/src/agents/tools/search-tools.ts` | 新建（工厂 + execute） |
| `packages/backend/src/agents/tools-schemas.ts` | 加 `searchContentInput/ArgsSchema` |
| `packages/backend/src/agents/skills/tool-slots.ts` | 加 `"content-search"` 绑定（一行） |
| `packages/backend/src/agents/skills/recap/definition.ts` | 加 `toolGroups` + instructions 追加 |
| `packages/backend/src/agents/tools/search-tools.test.ts` | 新建 mock 单测 |
| `packages/backend/src/test-real/{caseId}-real.test.ts` + `test-cases/{caseId}/` | 新建 real 端到端 |
| `packages/backend/src/services/content-search-service.ts` | 只加耗时日志，不改逻辑 |

## 十、风险与开放问题

1. **plain-Q&A 路由缺口（已知局限）**：无 skill 的普通问答 turn 只有 `BASE` 工具，
   "哪页讲过 X"类查找问若不触发 recap 则用不上本工具。MVP 接受该局限（real case 只覆盖 recap 触发查询）；
   验证有效后再三选一：拓宽 recap manifest（含"查找定位已学内容"，代价是全局录制 refresh）、
   新建轻量 lookup skill、或升为 `BASE` 常驻。
2. **manifest 冻结期**：本期任何人改 recap manifest 措辞都必须同步重评本工具的录制影响。
3. **snippet 半径**：`SNIPPET_RADIUS = 30` 是给人眼调的，若 §5 实验显示 LLM 引用时上下文不够，
   考虑工具侧独立半径（不改前端行为）。
