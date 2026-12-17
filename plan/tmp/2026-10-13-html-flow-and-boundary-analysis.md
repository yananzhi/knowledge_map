# HTML 产生全流程、结构与边界分析 + P0/P1 落地计划

> 阅读提示：本文先把基本单位钉死（body 片段 vs 完整文档 vs 展示页），再用一个完整跑通的例子
> 把"谁在何时写了什么字节"串起来，最后才谈 7 个优化项要怎么改、为什么跨文件 viz 不做。
> 每个机制都配具体场景 + ASCII 时序；精确行号收在末尾索引。
> 状态：分析完成。Phase 1（P0-2 + P0-3）已实现并验证（smoke 全绿，见 §9）。
> 跨文件 `viz/` 相关全部砍掉（多文件已废弃，见 §5.1）。

## 0. 基本概念定义（先把这些对应清楚）

### 0.1 最小单位：body 片段（LLM 只允许写这个）

**定义：body 片段 = `<body>…</body>` 之间的 innerHTML，不含 `<html>/<head>/<body>` 标签。**
LLM 通过 `create_node(html)` / `update_node(html)` / `edit_html(old/new)` 接触的永远是这个单位，
完整文档由代码包裹（`buildHtmlDocument`），LLM 永远看不到 `<head>`。

具体例子：一次 `create_node` 的 `html` 入参（page-gen 真实形状）：

```html
<h1>分数加减</h1>
<p>分母相同时，分子直接相加减：$1/2+1/2=1$。</p>
<div class="animation-container" id="anim-fraction"></div>
<button class="submit-btn" onclick="checkAnswers()">提交答案</button>
```

落盘的完整文档（`buildHtmlDocument("分数加减", body, "math-fraction-add", "math-fraction-add.html")`）是：

```
<!DOCTYPE html><html><head>…约 330 行框架代码…</head><body>${body}</body></html>
```

`nodeId/htmlFile` 会被直接插进 head JS（`submitAnswers` 的 `nodeId:"math-fraction-add"`、
`quiz-state-math-fraction-add` 的 localStorage key），见 [html-templates.ts](packages/backend/src/agents/html-templates.ts)。

### 0.2 复合单位：节点目录（一页一文件，展示页是派生的）

**定义：节点目录 = `nodes/{nodeId}/` 下的 `{nodeId}.html`（规范名）+ `node.json`（含 `html_files[]` + 可选 `primary_html_file` 绑定）。**
"用户看到哪一页"由 [html-files.ts](packages/backend/src/services/map/html-files.ts) 的
`pickPrimaryHtmlFile` / `pickBoundOrDerivedPrimary` 派生：`{nodeId}.html` 优先，否则字母序第一，
V14+ 有显式绑定则绑定优先。

具体例子（`nodes/math-fraction-add/`）：

```
nodes/math-fraction-add/
  node.json        { id, label, node_type:"page:intro", html_files:["math-fraction-add.html"], primary_html_file:null }
  math-fraction-add.html   ← 展示页（规范名命中）
  archive/                 ← 归档页，不再参与派生（恰好 3 段路径规则）
  viz/demo.html            ← 遗留多文件残留（见 §5.1，不再新建）
```

### 0.3 易混关系：body 行号 ≠ 文件行号

**定义：全链路 search/read/edit 的行号都是 body 相对行号**（`readHtmlBodyFromDisk` 先抽 body 再算行），
head 的 ~330 行框架代码永远不编号。Harness 的 `read/edit` 是文件绝对行号，两者不可直接对齐。

```
落盘文件行号          模型可见行号
1   <!DOCTYPE html>        （不可见）
…   <head>…330 行…        （不可见）
341 <body>                 （剥掉）
342 <h1>分数加减</h1>   →  line 1
343 <p>…</p>            →  line 2
```

结论：借 Harness 的 `insert_line` / `matchOffsets` 时，行号语义必须显式标注"body 行号"，
否则模型会拿 body 行号去对文件行号，错位整页。

### 0.4 核心判据：写操作三问（每次落盘前都要过）

1. **落到哪个文件？** → `resolveHtmlWriteTarget`（缺省复用当前展示页，无页面才用规范名）。
2. **会不会换掉用户正在看的页？** → `bindingChanges`（写前/写后展示页对比，不只是"是否规范名"）。
3. **正文合不合法？** → 题页（`page:quiz/exercise`）必须含 `data-q-id` 且 body script 不得覆盖
   `checkAnswers/evaluateAnswers/submitAnswers/getAnswers/postToHost/clearQuizState`。

## 1. HTML 从哪来：6 条写入链（逐步剖析，每条配场景）

```
用户一句话
  ├─A 主 Agent 直接建/改（create_node / update_node / edit_html）…§1.1
  ├─B 单页生成子 Agent（page-gen：plan→create→edit→self_check）…§1.2
  ├─C 动画注入子 Agent（animation-gen：read→edit→self_check）…§1.3
  ├─D 审核修复子 Agent（review：search/read→edit）…§1.4
  ├─E 学习链路自动建页（probe 摸底卷 / quiz 评估页）…§1.5
  └─F 人工旁路（import-html / merge-copy / 分享导入 / 自检修复）…§1.6
         ↓ 全部经 MapService.addHtmlFile（写锁 + 绑定不变量）落盘
```

### 1.1 主链路 A：create_node / update_node / edit_html（[html-tools.ts](packages/backend/src/agents/tools/html-tools.ts)，[map-tools.ts](packages/backend/src/agents/tools/map-tools.ts)）

场景：用户说"讲讲分数加减"，主 Agent（已激活 `html-authoring`）调：

```
turn 内工具序：
  create_node(node_id="math-fraction-add", html="<h1>…<div class=animation-container>…") 
    → buildHtmlDocument 包裹 → addHtmlFile 写 {nodeId}.html
  edit_html(node_id="math-fraction-add", old_string="<div class=\"animation-container\" id=\"anim-fraction\">…",
            new_string="<div …><canvas id=…>…<script>(function(){…})();</script></div>")
    → 读盘→抽 body→applyEditWithValidation→题页契约→重包→addHtmlFile
```

关键实现点：

- `create_node`（[map-tools.ts](packages/backend/src/agents/tools/map-tools.ts):217-240）：`normalizeHtmlFileName` 归一文件名，
  题页先过 `validateQuizBodyHtml`，再 `buildHtmlDocument` + `addHtmlFile`。single-file 模式下若 body 含
  `animation-container` 占位，回执强制追加"请继续 edit_html 填充"（:269-276）。
- `update_node(html)`（[map-tools.ts](packages/backend/src/agents/tools/map-tools.ts):750-821）：整页重写。
  缺省复用当前展示页（`resolveHtmlWriteTarget`），`viz_refs` 非空走 `buildIntroPageWithViz`，
  无 `viz_refs` 但磁盘有 `viz/*.html` 且新 body 含占位 → 自动回填已有 viz（:794-805，遗留兼容分支）。
  `switch_display_page=true` 才允许换展示页（与数据层 `allowBindingChange` 双保险）。
- `edit_html`（[html-tools.ts](packages/backend/src/agents/tools/html-tools.ts):394-549）：读盘→正则抽 body
  （`/<body[^>]*>([\s\S]*?)<\/body>/i`，抽不到回落 `cleanHtmlBody`）→ `applyEditWithValidation`
  → 非 viz 文件 + 题页再过 `validateQuizBodyHtml` → 按 viz/主 分别 `buildVizHtmlDocument` /
  `buildHtmlDocument` 重包 → viz 直写 `fse.writeFile`，主文件走 `addHtmlFile`。失败时 errorCode 8
  附 500 字头部片段（注意：这个片段将来要被行号替代，见 P0-3）。

### 1.2 子链路 B：page-gen（[page-gen-spec.ts](packages/backend/src/agents/sub-agent/page-gen-spec.ts)）

流程 `plan→create→edit→self_check`，maxSteps=25。`create_node` 精简版直接调 `MapService`，
不走 `AgentToolDef`；`htmlPath` 经 `runtime` 注入（`create` 成功后回填，后续 edit/self_check 用）。
`search_html/read_html_range` 在 `create` 前是 stub（"尚未生成 HTML，请先 create_node"），
`create` 后切到"从盘读最新"（edit 改文件，闭包必须重读）。

场景（一次真实形态的 run）：

```
step1 get_node(parent) → step2 create_node(初版 body，含 <div class="animation-container" id="anim-fraction">占位)
  → step3 search_html("anim-fraction") → step4 read_html_range(40-90)
  → step5 edit_html(占位→IIFE 动画) → step6 self_check(Playwright 结构校验) → 通过收尾
```

`node_type` 由 `inputs.constraints.node_type` 强制覆盖（防模型漏传/传错，`resolveTargetNodeType`），
题页 `create` 与 `edit` 双入口都过 `validateQuizBodyHtml`（堵"create 合规、edit 删光题目"转移漏洞）。

### 1.3 子链路 C：animation-gen（[animation-gen-spec.ts](packages/backend/src/agents/sub-agent/animation-gen-spec.ts)）

只编已存在节点的占位（无 `create_node`，无 `search_html`——`read_html_range` 够用），
maxSteps=15，`allowNesting=false`。`htmlPath` 缺失时可从 `inputs.nodeId+filename` 自举
（`dispatch_child` 直调跳过薄壳时的容错）。

注入规范（prompt 硬要求，LLM 必须遵守，否则样式污染/全局冲突）：JS 用 IIFE 包裹，
CSS 选择器以 `#anim-xxx` 为前缀，canvas 用 rAF + resize 处理。

### 1.4 子链路 D：review（[review-spec.ts](packages/backend/src/agents/sub-agent/review-spec.ts)，[edit-html-tool.ts](packages/backend/src/agents/sub-agent/edit-html-tool.ts)）

`search_html/read_html_range` 每次从盘读最新 + 通用 `edit_html` 工厂（含 quiz 守卫 + `editsApplied`
计数容器）。`runtime` 缺失时从 `inputs.nodeId+filename` 自举（`bootstrapReviewRuntime`，
DEV 事故 batch-16580_8wi457 的教训：拿错父节点 HTML 静默审错对象比失败更坏，故只认 inputs 不认 ctx）。
另有 `generic-spec`（review-v2，有界工具，见 §4.3）。

### 1.5 子链路 E：学习链路自动建页（[learning-tools.ts](packages/backend/src/agents/tools/learning-tools.ts):540-587）

probe 摸底卷：LLM 出题（`generated.questions`）→ 代码拼 body（题容器 `data-q-id` 由代码生成，
不是 LLM 手写）→ `buildHtmlDocument` → `addHtmlFile`。失败只 `logWarn` 不阻断（non-blocking）。
这类页面的题目结构天然规范，是 quiz 契约最不容易破的一路。

### 1.6 旁路 F：人工/系统写盘（不经过 LLM，但 observation 门必须兼容它们）

- `import-html`（[page-import-routes.ts](packages/backend/src/routes/page-import-routes.ts)）：人工上传完整文档，
  仅限空节点，文件名强制 `{nodeId}.html`，上限 20MB，需含 `<html` 或 `<body` 标记。**原样落盘，不经
  `buildHtmlDocument`**——head 可能是任意形状（儿童游戏页常见 `<canvas>+<script>'use strict'</script>`）。
- `merge_nodes`（[map-merge.ts](packages/backend/src/agents/tools/map-merge.ts)）：字节复制源页（同名唯一化），不合成内容。
  `combine_pages`：多页合成一规范名页 + 旧页进 `archive/`。
- 分享导入/导出（[share/remap.ts](packages/backend/src/services/share/remap.ts)：`remapHtmlUrls`）：按包内 id 集合
  最长优先改写 `/api/pages/{userId}/{nodeId}/`（绝对 URL 内化、query/hash 同改写、包外 id 不动）。
  extra JSON（wrongbook/quiz-evaluation）按字段定向改写。
- 自检修复（[selfcheck-repair-tools.ts](packages/backend/src/agents/tools/selfcheck-repair-tools.ts)）：
  `adopt/archive/backfill_binding`，修前 autoCommit 留 hash，修后重跑探针（与 Debug 人工按钮同入口）。

时序总图（以一次"建页+精修"为例）：

```
用户消息 ──► agent-flow(executeAgentFlow, 每 run 调一次 createAgentTools)
  │ run1（BASE + activate_skill）→ 激活 html-authoring
  │ runN（html 链 5 件懒加载：search/read/edit/explore/review）
  │   ├─ create_node ──► validateQuiz? ──► buildHtmlDocument ──► addHtmlFile[写锁+绑定检查]
  │   ├─ search_html ──► readHtmlBodyFromDisk ──► searchInHtml ──► formatSearchDetail
  │   ├─ read_html_range ─► readHtmlBodyFromDisk ──► readHtmlRange(150行/6000字先停)
  │   └─ edit_html ──► 读盘抽 body ──► applyEditWithValidation ──► quiz契约 ──► 重包 ──► addHtmlFile
  │        └─ 必要时 dispatch page-gen/animation-gen/review 子 Agent（独立上下文，runtime 传 htmlPath）
  └─ onWriteTool 首写回调 → bump revision（cancel/error 路径也能刷新前端）
```

## 2. 落盘 HTML 的解剖：代码补了什么（LLM 没写、但模型必须知道的部分）

### 2.1 head 框架代码（约 330 行，`buildHtmlDocument` 注入，LLM 不可见但运行时全量存在）

| 块 | 内容 | 对定位/编辑的影响 |
|---|---|---|
| KaTeX + MathJax CDN + `renderMath`/`MutationObserver` | `$..$/$$..$$` 自动渲染，动态插入 DOM 后自动重渲 | `edit_html` 回执的 LaTeX-in-script 提示与此对应；body script 里写 `$` 不会直接坏，但 KaTeX 就绪前有一帧原文 |
| 基础 CSS（`.example/.tip/.real-world/.counter-intuitive/.prerequisites/.animation-container/.interactive/.feedback-hint/.question/.quiz-result/...`） | 约 50 行，视觉一致性的来源 | search 骨架的 `SIGNIFICANT_DIV_CLASSES` 与之一一对应；LLM 自写 `<style>` 常与之冲突，review 方法论meeting 查 CSS 作用域泄漏 |
| `postToHost/goBack/submitAnswers/getAnswers/checkAnswers/checkSingleAnswer/escapeHtml/evaluateAnswers/goFullscreen` | 考试与导航通道；`submitAnswers/evaluateAnswers` 内插了真实 `nodeId/htmlFile` | **body 里重定义其中任何一个即破坏评估通道** → quiz-guard 的 `PROTECTED_FUNCTION_NAMES` 六件套；`getAnswers` 靠 `[data-q-id]` 收集，零题页判分静默失效 |
| quiz-state localStorage（`__saveQuizState/__loadQuizState/clearQuizState`，key=`quiz-state-{nodeId}`） | 刷新不丢作答；`{NODE_ID}` 占位未替换会导致全站同 key 串题 | `buildIntroPageWithViz` 必须透传真实 nodeId（注释里点名"否则每页共享字面量 `{NODE_ID}`"） |
| `buildIntroPageWithViz` 追加的 expand 脚本 + iframe toolbar（`toggleExpand/goFullscreen`、`viz-toolbar`、`viz-iframe`、`feedback-hint`） | 只在 `viz_refs` 路径注入，插在 `</body>` 前 | search 时看到的 `anim-*` 容器内容取决于"占位态 vs 回填态"，同一 query 在两态下匹配数完全不同 |

### 2.2 body 的三态（同一节点在不同时刻的样子不一样，定位策略必须分态）

1. **占位态**：`<div class="animation-container" id="anim-xxx"></div>` 或"加载中…"文本。
   `single-file` 模式 `create_node` 回执会点名"有 N 个占位未填"。
2. **回填态**：占位内是 IIFE `<script>` + `#anim-xxx` 前缀 CSS + canvas/控件。单行超长（minified JS）
   常见，`read` 的行预算会被 1 行吃光——这就是字符预算（6000/8000）存在的原因。
3. **题页态**：N 个 `[data-q-id]` 容器 + `data-answer/data-explanation` + 提交/评估按钮。
   `countQuizQuestions` 只数正文（先取 body 作用域，再剔注释与 script 块），`head` 里的
   `'[data-q-id]'` 字符串字面量与 `function checkAnswers` 真定义必须排除（[quiz-guard.ts](packages/backend/src/agents/sub-agent/quiz-guard.ts):98-107）。

### 2.3 清洗与归一（写盘前代码对 LLM 输出的"整形"，定位时要反向意识到）

- `cleanHtmlBody`：去 markdown 围栏 + 截掉末尾 HTML 闭标签之后的 LLM 解说。
  含义：模型在 `html` 参数里夹解说词不会进盘，但 `edit_html` 的 `old_string` 若复制了围栏则永远对不上。
- `collapseDoubleBackslashLatex`：`\\times`→`\times`（LLM 把 JSON 转义习惯带进 html 的实证修复）。
  前端 `MessageContent.tsx` 有 twin 实现。
- `readHtmlBodyFromDisk` 与各路 `bodyMatch[1].trim()`：读写两侧都在掐头尾空白（保真问题，见 P0-4）。

## 3. 读→搜→改闭环现状（与 7 个优化项一一对应）

### 3.1 搜：`searchInHtml`（[html-search.ts](packages/backend/src/agents/html-search.ts):197-259）内存子串匹配

`query===""` 直接空；`context≤10/max≤20` 硬钳；相邻窗口合并；返回 `matches/totalMatches/truncated/allMatchLineNums`。
`formatSearchDetail` 按 `selectDetailLevel`（0→full，1-3→full，4-max→compact，超 max→index）+ 2000 字自动降级；
`index` 档含簇分布（`clusterMatchLines`，gap=30，按密度排序）+ "建议优先读取 line X-Y"。
主 Agent 版 `toModelOutput` 只给 detail 防 double-encode（好设计，保留）。

### 3.2 读：`readHtmlRange`（[html-search.ts](packages/backend/src/agents/html-search.ts):265-335）双预算先到先停

`min(maxLines,200)` 与 `min(maxChars,8000)` 双预算逐行累积；首行即超预算则硬截该行并注 `[单行超长已截断]`；
返回 `truncatedBy: lines|chars|null + returnedChars`。**但 `toModelOutput` 只回 `lines`，截断注脚丢了**
（P0-2 要修的正是这个：[html-tools.ts](packages/backend/src/agents/tools/html-tools.ts):338-345）。

子 Agent 另有两套：`shared-html-tools`（同预算同降级）与 `bounded-html-tools`
（`search_bounded 5×2`、`read_bounded 单次60/全轮120`、`read_visual_report≤1000字`，钳制明示不抛错，
最坏 6 步约 21k tokens 可预期）。

### 3.3 改：`applyEditWithValidation`（[file-edit.ts](packages/backend/src/agents/file-edit.ts)）精确+容错

`validateEdit`（同串拒绝 code 1、空串 code 2、找不到 code 8、多匹配 code 9）→ `applyFileEdit`
（`replaceAll` 用 `replaceAll` 回调式防 `$` 特殊模式，删除吞尾换行防空行）→ 写后"真变了？"复检。
`findActualString` 的 trimmed fallback 是 HTML+LLM 场景的必要容错（缩进差一点也能救），
Harness 的 strict verbatim 不可照搬。

### 3.4  gate 现状：散在各处的"软门"，没有统一 observation

- 路径门：`path-guard`（`..`/绝对路径拒收，`normalizeHtmlFileName` 归一）。
- 绑定门：`guard.ts`（`resolveHtmlWriteTarget.bindingChanges` 预判）+ `addHtmlFile(s)` 数据层不变量
  （`allowBindingChange` 未声明即抛 `BindingChangeError`，写前检查、拒绝不落盘）。
- 内容门：quiz 结构契约（零题拒收、body 覆盖核心函数拒收，`node.json` 不可读时 fail-open + `logWarn`）。
- 语言门：`new_string` 的 Unicode 数学符号拦截（`guardForTool("edit_html")`，`∞≠≈⋯`、裸 `sqrt` 等）。
- 并发门：`MapService.withWriteLock` 按 user 串行化 `addHtmlFile/writeNode` 等，但 **`edit_html`
  的"读盘→改 body→重包→写盘"不在同一把锁里**（读在锁外，写才进锁），TOCTOU 窗口真实存在；
  C6/D6 测试覆盖的是"cancel/并发不崩+可回退"，不是"不覆盖"。

## 4. 子 Agent 工具矩阵（实现时别漏改）

| 工具 | 主 Agent（[html-tools.ts](packages/backend/src/agents/tools/html-tools.ts)） | explore/review（`shared-html-tools`） | page-gen（自有精简版） | animation-gen（自有精简版） | review-v2（`bounded-html-tools`） |
|---|---|---|---|---|---|
| search | `search_html(node,query,filename)` 全预算 | 同名同预算，`getBodyContent` 注入 | `buildSubAgentHtmlTools`（盘读最新） | 同左（含 search，不像注释说的"不含"——代码实际含，注释过时） | `search_bounded(5×2钳制)` |
| read | `read_html_range` 全预算 | 同名 | 同左 / stub（create 前） | 同左 | `read_bounded(60/120)` |
| edit | `edit_html`（viz 分支+quiz 契约+link） | 无（只读） | 精简 `edit_html`（题页契约，无 viz 分支） | 精简 `edit_html`（无 quiz 契约） | 通用 `edit_html` 工厂（quiz 守卫+计数） |
| 观察写入点 | 无（P0-1 要加） | 无 | 无 | 无 | `readBudget.usedLines` 已有跨调用计数器（可复用模式） |

注意：`ToolContext`（[context.ts](packages/backend/src/agents/tools/context.ts)）是各 `makeXxxTools(ctx)` 的唯一入参，
observation 存储放它最自然；但 `createAgentTools` 在 `executeAgentFlow` 内**每 run 调一次**
（[agent-flow.ts](packages/backend/src/agents/agent-flow.ts):904），run1→runN 是多次调用，
per-run 的 `Map` 跨 run 即失忆——P0-1 的作用域设计必须处理这一点（见 §7.2）。

## 5. 边界清单（实现前必须承认的约束）

### 5.1 多文件已废弃 → 跨文件 viz 不做（用户确认，证据如下）

- `single-file` 模式 `edit_html` 拒 viz 路径（[html-tools.ts](packages/backend/src/agents/tools/html-tools.ts):419-427），
  `update_node` 拒 `viz_refs`（[map-tools.ts](packages/backend/src/agents/tools/map-tools.ts):778-782）。
- `context-prompts.ts:178,223` 明令"不要调用 generate_viz"；`generate_viz` 工具实际不存在
  （仅两处 stale `detail` 文案残留"请先调用 generate_viz"，实现时顺手改掉）。
- [map-service.ts](packages/backend/src/services/map-service.ts):1125 注"multi-file viz pattern is being deprecated"，
  clone 不再复制 `viz/`。
- `pages.ts` 仍服务 `viz/*.html`（遗留可读），`cleanupOrphanVizFiles` 做 best-effort 孤儿清理。
- 结论：**不做 `list_html_files`（原 P1-6 候选），`insert_html` 仅支持主文件 body，
  viz 路径直接拒绝（与 edit_html 同文案）**。`search_html` 的 `filename` 传 `viz/` 遗留文件时保持可读
  （兼容旧数据），但不再为它做新功能。

### 5.2 坐标系：body 相对行号是铁律

所有行号（search 匹配、read 窗口、多匹配错误行、insert 行）一律是"body 行号"，文案必须带"body"字样。
`readHtmlBodyFromDisk` 的 `.trim()` 会让第 1 行前移——P0-4 修保真时统一去掉读侧 trim，
写侧 `cleanHtmlBody` 的 trim 保留（那是 LLM 输入清洗）。

### 5.3 正则抽 body 的三处重复与极限

`/<body[^>]*>([\s\S]*?)<\/body>/i` 共 5 处（主 edit、page-gen edit、animation-gen edit、
edit-html-tool、html-io）。非贪婪取首个 `</body>`：body 内 JS 字符串若含 `"</body>"`
（极少，但动画代码里可能拼字符串）会提前截断。P0 不动它（改解析器风险收益比差），
observation 的 hash 以"抽到的 body"为准（读写同函数即自洽）。

### 5.4 head 字面量污染（quiz 守卫已处理，observation/cluster 复用时别重蹈）

head 含 `'[data-q-id]'` 字面量与 `function checkAnswers` 真定义。任何对**整文档**的 grep/计数/
hash 语义都要先定作用域：题目计数与覆盖检测只看 body（`extractQuizCheckScope`）；
observation 版本 hash 也只对 body（与 edit 比对的单位一致）。

### 5.5 大文件三条防线（别绕过）

`get_node(include_html)` 20KB 自动降级骨架 → `search` 20/10 钳制+2000 字降级 →
`read` 150行/6000字先停。`insert_html` 的 `new_str` 也要预算（建议单次 ≤200 行且 ≤8000 字，
超量拒绝并提示拆次），否则"小工具"变成 token 大洞。

### 5.6 描述文案 = 录制 hash 的一部分（改文案即改测试）

- `skill-assembly-order.test.ts` 注释点名：`read_html_range` description 加预算说明只动 S8/S9 hash。
  `search_html/edit_html` description 动了同理。
- `test-cases/*/tool-schemas.expected.json` 锁全量工具 schema（含 description）。
  新增 `insert_html`（P1-5）与任何 description 改动都要跑刷新流程（先失败测试证明，再更预期）。
- `tool-order-snapshot.test.ts` 锁工具顺序：新工具插位必须更新快照。

### 5.7 并发真相：单机写锁防不住"读→改→写"竞态，用户侧也写盘

- 同进程：`withWriteLock` 只串行化每次 `addHtmlFile` 调用内部，`edit_html` 的读与写之间可插
  另一个 `edit_html` / `update_node` / 自检修复 / batch 预构建写盘 → 后写者静默覆盖先写者。
- 跨进程/跨设备：Electron 与 server 双模式共享 `dataDir` 语义，后端是多实例可并行（以部署为准）。
- 用户直写：`PUT label/status`、`move/clone/delete`、`import-html`（仅空节点）、分享导入、
  自检修复都会改同一节点目录。observation 的"版本过期"必须把这些旁路都算成"盘上已变"，
  不能只认 agent 自己的写。

## 6. 七项优化的修订结论（结合上面边界）

| # | 原项 | 修订结论 |
|---|---|---|
| P0-1 | observation 门 | 做。范围收敛：只管**主 Agent** `search_html/read_html_range/explore_html/get_node(include_html)`→`edit_html/insert_html` 同一展示页；子 Agent 沿用"每次从盘读最新"，不加门（它们的 read/edit 已在同一 run 内闭环）。作用域见 §7.2（不能是 per-run Map，必须跨 run）。`import-html` 仅空节点，与门无交集。 |
| P0-2 | read 截断 footer | 做。一行级改动：`toModelOutput` 拼 `Lines X-Y (total N)[截断…]`。连带把同文件 `display` 的注脚措辞统一。 |
| P0-3 | 多匹配带行号 | 做。`validateEdit` 增 `matchLines`（body 行号，最多列前 N 个，如 10 个，超量注"等 M 处"），`edit_html` 失败文案升级，**去掉 500 字头部片段**（它常把 head 噪音塞给模型，行号+簇更有效）。errorCode 不变（1/2/8/9），避免 breaking。 |
| P0-4 | 读写保真 | 做。读侧去 `.trim()`（`html-io` + 4 处 edit 的 `bodyMatch[1].trim()` 改为不掐头尾，只在展示/比较时容忍）；匹配侧保留 trimmed fallback 不动。回归验证：现有 search/read/edit 单测先跑，凡断言 trimmed 行为的逐个审（预期是"更严"，不是"放水"）。 |
| P1-5 | insert_html | 做，但改形态：**独立小工具 `insert_html(node_id, filename?, insert_line, new_str)`，仅主文件**（viz 拒绝），body 行号语义写准（"插在第 N 行之前"，`0`=文首，`=总行数`=文末，范围外拒绝），quiz 契约 + observation 门与 edit 同规，`new_str` 预算 200行/8000字。选独立工具不选 `edit_html` 加参：参数正交（无需 old_string），且工具顺序快照可显式Review。 |
| P1-6 | list 文件发现 | **不做**（多文件废弃）。替代：`search_html` 在 `filename` 缺席且主文件不存在时，回"候选顶层页列表+请指定"（只读 `findHtmlFiles`，不新增工具，不改 schema）。 |
| P1-7 | data.clusters | 做。`search_html` 的 `data` 加 `clusters`（`clusterMatchLines(allMatchLineNums)` 全量簇+总数），`toModelOutput` 不变（防 double-encode 保留）。`inputSchema/description` 不动 → 不碰 hash。 |

 dropped 项回执：跨文件 viz 不做的原因不是"难"，是"方向错"——新页全是单文件，旧 viz 只读兼容。
把精力花在单文件 body 的 observation/insert/行号上，收益更大。

## 7. 落地计划（顺序即依赖序，每步 TDD：先失败测试→实现→回归）

### 7.0 地基（不改行为，只钉测试与基线）

- 为 `html-search.ts` 的 `readHtmlRange` 截断、`searchInHtml` 簇、`file-edit.ts` 的多匹配各补 1 个
  "当前行为锁定"单测（只读不断言未来行为），`node scripts/test.mjs smoke` 基线全绿存档。
- 输出本文件（已做）即 Phase 0 交付。

### 7.1 Phase 1：只改运行时文案（零 schema 变更，hash 零影响）→ P0-2 + P0-3

1. `read_html_range.toModelOutput` 拼 footer（含 `truncatedBy` 注脚），单测：构造 `truncatedBy:"chars"/"lines"/null`
   三态断言模型文本含/不含注脚。
2. `validateEdit` 返回 `matchLines: number[]`（body 行号，上限 10 + 总数），`file-edit.test.ts` 增
   "三匹配回三行号"用例；`edit_html` 失败文案改"它在 body Lx/Ly/Lz 都出现了…"并删 500 字片段，
   `tools.test.ts` 对应断言更新。
3. 回归：`smoke` 全绿；`tool-schemas.expected.json` 应零变更（若有 diff 说明误碰了 schema，停下）。

### 7.2 Phase 2：observation 门（P0-1，唯一有设计分叉的一步）

设计（推荐，待实现前最后确认）：

```ts
// 新模块 agents/html-observation.ts（纯逻辑 + 薄存储，可单测）
key = `${userId}␟${nodeId}␟${file}`   // filename 归一后（含 .html）
value = { bodyHash: sha1(body), mtimeMs, size, updatedAt: Date.now() }
observe(key, body, stat)  // search/read/explore/get(include_html) 成功后写
requireFresh(key, bodyNow, statNow):
  无记录 → { ok:false, code:"FS_NOT_OBSERVED", remedy:"先 search_html/read_html_range 定位再 edit" }
  hash 不一致 → { ok:false, code:"FS_STALE_VERSION", remedy:"盘上已变，请重读后再编 old_string" }
  一致 → { ok:true }（edit 写盘后用新 body 刷新记录）
```

- 存储放哪：**不能**是 `ToolContext` 实例字段（per-run 失忆，见 §4）。
  推荐 `MapService` 实例上的 `WeakRef`？不行——`MapService` 也是 per-run `new`。
  可选：(a) 进程级 `Map`（key 含 userId，最简，单机够用，多实例部署下退化为"尽力而为"，fail-open 语义不变）；
  (b) 跟 `turnRegistry` 同寿命的 turn 级存储（跨 run 同 turn 共享，跨 turn 失忆——仍比 per-run 好，且天然防无限膨胀）。
  **推荐 (b) 优先，(a) 做兜底**：先查 turn 存储，无则查进程 Map（给子 Agent/旧调用留 fail-open 口）。
  最终选型在实现 PR 前用 1 个对照单测钉死（"跨 run 同 turn 可见，跨 turn 不强制"）。
- 写入点（主 Agent 4 处）：`search_html` / `read_html_range` / `explore_html`（回报告时记"已定位该页"，
  hash 取执行后盘上 body）/ `get_node(include_html=true` 且未降级骨架时)。
- 读取点：`edit_html` + 新 `insert_html` 执行前。子 Agent 不设门。
- 旁路兼容：任何 `addHtmlFile` 成功即刷新该 key（edit 自写不触发"过期"）；`import/merge/自检修复`
  走同一 `addHtmlFile`，天然使旧观察过期 → 下一次 edit 收到 STALE 而不是静默覆盖。
- 文案：`FS_NOT_OBSERVED` / `FS_STALE_VERSION` 只出现在 `display/detail`，**不改 `result:"error"` 形状**，
  前端卡片零改。

### 7.3 Phase 3：结构化数据（P1-7，无 schema 变更）

- `search_html.data.clusters = clusterMatchLines(allMatchLineNums)`（已有纯函数，直接装配），
  单测：3 簇输入断言簇排序（密度优先）与 `data.clusters` 透出；`toModelOutput` 快照零变更。

### 7.4 Phase 4：新工具（P1-5，唯一改 schema 的一步，放最后）

- 新增 `insert_html`（html-authoring 槽位，`tool-order-snapshot` 与 `tool-schemas.expected.json` 全量刷新，
  `skill-assembly-order` hash 预期变更并记录）。
- 语义钉死：`insert_line` 为 body 0-based"插在该行之前"，`0`=文首，`=总行数`=文末；
  越界/`new_str` 超预算/viz 路径/题页契约失败一律 fail-closed 中文回执。
- 自带单测：文首/文中/文末/越界/超预算/viz 拒绝/题页删题拒绝 7 件。

### 7.5 每一相的验收（死命令，不含验收的设计不许开工）

- 每相至少 1 条 mock 端到端（`tools.test.ts` 或 `test-cases/`）：建→搜→读→改→复读回路；
  observation 相加"无观察拒收 + 盘变 stale"两条；insert 相加"占位注入一次成功"一条。
- 跑 `node scripts/test.mjs smoke`（小改）或 `pre-commit`（跨模块/动共享层时）。
- 纯文案相要求 `tool-schemas.expected.json` 零 diff；新工具相要求 diff 全部可解释（只有新增工具+顺序快照）。

## 8. 风险与回滚

- R1 observation 误拦正常流（模型先 `get_node(include_html)` 小文件直编）：写入点已含该路径，误拦率应≈0；
  若线上仍误拦，回滚开关 = 缺记录时 fail-open（1 行），先放行再补观察。
- R2 去 trim 导致既有单测红：逐个审 diff，凡"模型能从行号自洽"的接受新预期，凡"把 head 噪音带入"的打回。
- R3 insert 行号歧义（0-based vs 1-based）：文案写死"body 0-based 插前"，参数名保持 `insert_line`（与 Harness 同名，
  降低熟悉成本），description 首句即定义，不给模型猜的机会。

## 末. 关键文件行号索引

- 模板与清洗：[html-templates.ts](packages/backend/src/agents/html-templates.ts)（`cleanHtmlBody`:11，`buildHtmlDocument`:36，`buildVizHtmlDocument`:449，`buildIntroPageWithViz`:572）
- 主工具：[html-tools.ts](packages/backend/src/agents/tools/html-tools.ts)（search:169，read:270，edit:394，explore:562；read toModelOutput:338；viz 拒绝:419）
- 建/改页：[map-tools.ts](packages/backend/src/agents/tools/map-tools.ts)（create:180-285，update:750-838，single-file 分支:778，viz 缺失:788）
- 搜/读纯函数：[html-search.ts](packages/backend/src/agents/html-search.ts)（search:197，read:265，骨架:362，簇:589，detail:638）
- 编辑引擎：[file-edit.ts](packages/backend/src/agents/file-edit.ts)（校验:90，多匹配:122，入口:144）
- 读盘：[html-io.ts](packages/backend/src/agents/html-io.ts)（`readHtmlBodyFromDisk`:13，带 `.trim()`）
- 子工具：[shared-html-tools.ts](packages/backend/src/agents/sub-agent/shared-html-tools.ts)，[bounded-html-tools.ts](packages/backend/src/agents/sub-agent/bounded-html-tools.ts)，[edit-html-tool.ts](packages/backend/src/agents/sub-agent/edit-html-tool.ts)，[page-gen-spec.ts](packages/backend/src/agents/sub-agent/page-gen-spec.ts)（create:383，edit:439），[animation-gen-spec.ts](packages/backend/src/agents/sub-agent/animation-gen-spec.ts)（edit:202），[review-spec.ts](packages/backend/src/agents/sub-agent/review-spec.ts)
- 守卫：[quiz-guard.ts](packages/backend/src/agents/sub-agent/quiz-guard.ts)（覆盖检测:70，计数:115，校验:122），[path-guard.ts](packages/backend/src/agents/path-guard.ts)，[guard.ts](packages/backend/src/agents/guard.ts)（edit 语言门:615）
- 数据层：[map-service.ts](packages/backend/src/services/map-service.ts)（addHtmlFile:480，addHtmlFiles:493，绑定不变量:504-512，viz 不复制:1125），[html-files.ts](packages/backend/src/services/map/html-files.ts)，[html-target.ts](packages/backend/src/services/map/html-target.ts)
- 装配：[tools/index.ts](packages/backend/src/agents/tools/index.ts)（`createAgentTools`:175），[context.ts](packages/backend/src/agents/tools/context.ts)，[agent-flow.ts](packages/backend/src/agents/agent-flow.ts)（装配:904，首写回调:1147，edit 进度:1486），[html-authoring/definition.ts](packages/backend/src/agents/skills/html-authoring/definition.ts)
- 旁路：[page-import-routes.ts](packages/backend/src/routes/page-import-routes.ts)，[share/remap.ts](packages/backend/src/services/share/remap.ts)，[selfcheck-repair-tools.ts](packages/backend/src/agents/tools/selfcheck-repair-tools.ts)，[plan-tools.ts](packages/backend/src/agents/tools/plan-tools.ts)（single-file:159，多步 viz/_plan.json:177-186），[utils.ts](packages/backend/src/agents/tools/utils.ts)（viz 清理:83）
- Harness 对照：`D:\work_dir\deepseek-harness\packages\fs\tool-fs\src\{read.ts,read-render.ts,edit.ts,write.ts,index.ts}`，`tool-str-replace-editor\src\index.ts`，`tool-fs-search\src\{grep.ts,glob.ts,search-core.ts,index.ts}`，`fs-observation-policy\src\index.ts`

## 9. 实施记录

### Phase 1（2026-10-13，P0-2 + P0-3，纯运行时文案、零 schema 变更）

改动（4 文件，+224/-7，`tool-schemas.expected.json` 零 diff）：

- `file-edit.ts`：新增 `MAX_MATCH_LINES=10` + `findMatchLines(content, search)`（offset→body 行号，
  二分查行，多行 search 报首行）；`ValidateEditResult`/`ApplyEditResult` 增可选 `matchLines`；
  多匹配 message 改中文行号版（`它们在 body L2、body L4 都出现了…`），errorCode 保持 1/2/8/9。
- `html-tools.ts`：`read_html_range.toModelOutput` 截断时拼 footer
  （`[Lines X-Y (total N body lines)，已截断：达 6000 字符/150 行上限，内容不全。请缩小行号窗口分段读取后再编 old_string。]`）；
  `edit_html` 失败分支删 500 字头部片段（行号已由引擎 message 给出），`detail` 只留 `错误代码: N`。
- 测试：`file-edit.test.ts` +3（行号/上限/多行首行），`tools.test.ts` +3
  （chars 截断 footer / 未截断无注脚 / 多匹配行号+无片段+code 9）。TDD 双红灯已验（import 失败 + 2 失败）。

验证：`file-edit` 41/41、`tools`+`html-search` 回归 207/207、子 Agent edit 链 59/59、
`smoke` 全绿（249s）。

调用链备注：`toModelOutput` 是 AI SDK v6 标准机制
（`node_modules/ai/src/prompt/create-tool-model-output.ts:23`，
`if (tool?.toModelOutput)`），生产链路经它把工具结果转模型文本——P0-2 修复点正确。

### Phase 3（2026-10-13，P1-7 `data.clusters`，无 schema 变更）

改动（2 文件，+77/-2，`tool-schemas.expected.json` 零 diff）：

- `html-tools.ts`：`search_html` 的 `data` 加 `clusters: clusterMatchLines(allMatchLineNums)`
  （全量簇、密度优先）；`toModelOutput`/`inputSchema`/`description` 全不动。
- 测试：`tools.test.ts` +2（簇数组形状+密度排序 / `toModelOutput` 不含 clusters JSON）。

验证：新测试 2/2，`tools`+`file-edit`+`html-search`+子 Agent search 链回归 223/223。
既有断言全是字段级读取（无 `deepStrictEqual` 锁整个 `data`），加字段安全。

### Phase 2（2026-10-13，P0-1 observation 门，strict）

设计（已拍板）：turn 级（`traceId`→`skillTurnShared.htmlObservationTurnStore`，run1 新建、
runN 递归复用）优先 + 进程 Map 兜底；判定逻辑两层一致（无记录→NOT_OBSERVED，
hash 不一致→STALE，一致→放行+写后刷新）；文案只进 display/detail，不改
`result:"error"` 形状；误拦回滚开关 = `lenientNoRecord`（一行）。

改动（8 文件，`tool-schemas.expected.json` 零 diff——description/inputSchema 全未动）：

- 新模块 `agents/html-observation.ts`（纯逻辑 + 薄存储）：`bodyHash`（sha1，只对 body）、
  `makeObservationKey(userId/nodeId/file)`、`HtmlObservationStore`（observe/requireFresh/
  forget/clear）、`HtmlObservationGate`（turn 优先 + 进程兜底双写，双查）。
- `tools/context.ts` + `tools/index.ts`（第 20 参）+ `agent-flow.ts`（`AgentFlowInput`、
  `skillTurnShared`、`createAgentTools` 第 20 位实参）：turn 存储透传链。
  直构 runN 的老测试缺席 ⇒ 只走进程兜底。
- `tools/html-tools.ts` 6 处挂钩：`get_node(include_html` 未降级时观察）/
  `search_html`（零匹配也记）/`read_html_range`/`explore_html`（成功后按展示页记）/
  `edit_html` 执行前门判定（fail-closed）+ 写盘成功后刷新。
- 测试：`html-observation.test.ts` 新建 13 件（hash/key/单层 8 条）；
  `tools.test.ts` +4（NOT_OBSERVED 拒收+盘不变 / search 后放行 / 旁路写盘 STALE /
  read 建观察）+ P0-3 用例补 search 前置；
  `map-tools-quiz-contract.test.ts` 5 处 edit 前补 `observeForEdit`
  （污染用例：node.json 腐坏后 search 建不了观察，门按 NOT_OBSERVED 拒，断言改二选一）。

验证：新测试 13+4 全绿；触及区回归 263/263；`smoke` 全绿（226s）。
已知 fallout（strict 代价）：`58/59/60/84` 等 mock case 的 `edit_html` 序列无先读，
跑 `test:cases` 时会新增失败——留待 Phase 2.5 批量补先读步骤（另起 commit）。

### Phase 2.5（2026-10-13，mock 用例补先读，纯 fixture 改动）

7 件无录制 mock case 在首个 `edit_html` 前插 `search_html` + expected 加一行
（`59-css-scope-isolation` / `60-edit-html-failure-retry` / `62-div-fullscreen-api` /
`63-no-legacy-tools-called` / `64-no-orphan-cleanup` / `65-animation-latex-rendering` /
`84-language-mixed-review`，84 无 expected 块只改序列）。
有录制的 `57/59A` 回放走录制（case.json 改动不生效）且录制本身已过期
（干净树上也红，stash 验证），留待重录，不在本轮动。

### P0-4（2026-10-13，读侧去 trim 保真）

改动：`html-io.readHtmlBodyFromDisk` + 主 edit / page-gen edit / animation-gen edit /
通用 edit 工厂 4 处 `bodyMatch[1].trim()` 去 trim（行内空白原样，行号与盘上字节对齐）；
匹配侧 trimmed fallback 保留不动；`cleanHtmlBody`（写侧 LLM 输入清洗）保留 trim。
`page-gen` 的风格参考截断（`bodySkeleton`）与 `quiz-extract` 的题目抽取未动（展示/解析侧，
非行号坐标系）。

测试：新建 `html-io.test.ts` 4 件（首尾空白保留/空行行号/search-read 同函数自洽/无 body 回落）；
既有 `tools.test.ts` 2 处硬编码行号跟随保真语义（clusters `[2,4]→[3,5]`、read `[2-5]→[3-6]`）。
验证：触及区 307/307；`backend:manifest` 全绿。

### Phase 4（2026-10-13，P1-5 `insert_html` 新工具，唯一改 schema 的一步）

- 工具：`html-authoring` 槽位新增 `insert_html(node_id, filename?, insert_line, new_string)`，
  插 `edit_html` 之后。语义钉死：body 0-based“插在该行之前”，0=文首，=总行数=文末，
  越界/`new_str` 超预算（200 行/8000 字）/viz 路径/题页契约失败一律 fail-closed 中文回执；
  observation 门 + quiz 契约与 edit 同规；成功回 `data.link`（SSE/卡片透传只认 link）。
- 装配：`tool-names.ts` 链 5→6 件 + 白名单 5→6 项；`tool-order-snapshot`（S8/S9 5→6 件）、
  `html-authoring-slot`（TC-M13-1/2/5）、`skill-assembly-write-guard`（TC-M13-7/8）、
  `skill-assembly-order`（HTML_CHAIN + S8/S9 金标重 bake：systemHash 全同，
  toolsHash `fb50766a→b71fef16` / `619846d8→529b955d`，prefixHash 同步变）全量刷新。
- 测试：`tools.test.ts` +6（无观察拒收/文首文中 sta文末一次成功+link/越界/超预算/viz 拒绝/参数校验）。
  TDD：insert 实现前门测试先红（门不存在），槽位/顺序快照按预期红（4 处）后刷绿。
- 验证：新测试 6/6；槽位/顺序/白名单 13+29 全绿；`backend:manifest` 全绿（1737+818）。
