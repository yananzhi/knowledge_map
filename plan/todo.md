

# 测试的问题或者自己打算做的

## 🟠 P1 内置依赖图 seed 升级：LLM 合并用户改动（**当前只做提示，合并不做**）

**背景（2026-10-03 决策）**

内置依赖图目录方案已定：

| 位置 | 性质 |
|---|---|
| `knowledge/` | **seed**：随包发布、**只读**、不可修改（用户可查看与拷贝） |
| `data/{userId}/dependency-graph/` | **用户工作区**：可改；工具与编辑器都读这里 |

**初始化规则**：启动时若用户目录为空 ⇒ 把 seed **全部拷贝**过去（工具依赖它，
所以必须在工具被调用前完成，不能懒到"打开编辑器才拷"）。

**升级规则（本次要留的坑）**：

用户拷过去的 seed 数据**要带一个 seed 版本标记**（记录"这份来自哪个 seed 版本"）。
将来发布新版 seed 时：

1. 用户文件**从未修改过**（内容 hash == 该版本 seed 的 hash）⇒ **直接静默更新**为新版
2. 用户文件**已修改过** ⇒ **给用户提示**："内置依赖图有新版本，是否要合并？"
   - 合并动作**暂不实现**（本次只做提示）
   - 将来合并可**交给大语言模型**做（把"用户的修改"与"seed 的变更"一起喂给 LLM 产出合并结果）

**为什么记这条**：数学图这次修了大量错（如整体方向反向、小学数学几何度量整块缺失、
helpful 误标导致学生漏学）。这些修正**必须能到达老用户**；但用户自己也改过的话
不能粗暴覆盖。所以需要"未改静默更新 / 已改提示合并"这条分叉。

**待办范围**：
- [ ] seed 版本标记（存哪、格式）——建议 `data/{userId}/dependency-graph/_seed-manifest.json`
- [ ] 启动时拷贝 + 版本比对 + "未改则更新"逻辑
- [ ] 已改时给用户提示（**本次只做提示**）
- [ ] （未来）LLM 合并"用户修改 ⨯ seed 变更"

**相关**：编辑器「打开内置依赖树」当前读的是 `data/` 下的存量 `graph.yaml`，
**并非** `knowledge/` 里整理好的数学图 —— 接线也在这条待办里一并处理。
详见 [docs/内置依赖树/依赖图正确性验证流程.md](../docs/内置依赖树/依赖图正确性验证流程.md)。


## 🔴 P0 长程任务 planner 步数耗尽 → planning 失败（Max Step 20 → 100 + 降级派发）

线上 `batch-27116_124xww`（commit `75e6b79`）：planner 20 步撞顶、未调 `dispatch_pending`，
整批 planning 失败、10 个已写好的子任务全被丢弃、零页面交付。根因 = Max Step 太小 +
9/19 次 `write_subtask_spec` 被前置校验拒绝 + 无 dispatch 即 `throw` 无降级。
**待修**：plan turn `maxSteps` 20 → 100，并让"有 pending 时步数耗尽强制派发"。
详见 [plan/bug追踪/bug-长程任务planner步数耗尽.md](bug追踪/bug-长程任务planner步数耗尽.md)。

## 这里把跟nodeid相关的代码写到一个类里面
解决冲突的，生成的，检查的。

检查这些代码，是否还有冲突。

# 这里还有一个重要的，就是留几个内置的聊天记录exmaple

# 在手机端访问的时候, 在页面  里面中去点 知识地图  ，显示是一个空的东西，而不是像在下面点地图， 显示知识地图，

或者就不要在页面   那里，显示知识地图的标签了吧


## 有一个非常小的优化，当第一次配置第一个 LLM 的时候，但是没有选择这个 LLM。用户还需要再选一次，这个完全没有必要。如果用户只配了一个 LlM 默认选中。

## ~~如果没有配置llm，用户在聊天框输入消息，系统自动回复，llm未配置，请配置llm，同时返回对应的链接。~~ 已完成（2026-06-22）

## KnowledgeMap.test.tsx 长按测试 flaky（d3-timer 无限循环）

`src/components/KnowledgeMap/KnowledgeMap.test.tsx` 中 `long-press on node opens bottom-sheet context menu` 测试偶发失败。
错误：`Aborting after running 10000 timers, assuming an infinite loop!`，由 d3-timer 的 `requestAnimationFrame` 循环触发。
非本次改动引入，改动前单独跑该文件可通过，全量跑时偶发。需排查 jsdom + d3-timer/fake-timer 的交互问题。

## 这里还有珍上重要的功能，如果使用electron， 打开服务端口，可以在局域网通过网页访问。

## review 子 agent还是不work

2026年6月15日 23:23:03 ，当前的环境还在。


## 如果用户的电脑没安装git ， 提示用户安装git
用户如果没有安装git，历史管理的功能不可用。
最后有一个git的下载页面。


## ~~我们内置整个软件的说明文档，当用户询问这个软件如何使用，llm自己检索查询我们的说明文档回答用户。~~ 已完成（2026-06-22）




## 大文件编辑代码 Review 遗留改进项

> 来源：[大文件编辑代码Review报告](../docs/review/大文件编辑代码Review报告.md) §8 "按优先级排序的改进建议"
> 已完成的 P0/P1/P2 项：edit_html 描述矛盾修复、filename 路径遍历校验、abortSignal/超时、死函数删除、readHtmlBodyFromDisk 提取、editHtmlArgsSchema 移至顶层、extractIdClass 正则增强、formatCompactDetail O(n²) 优化、extractDomSkeleton JSDoc 限制说明

| # | 项 | 优先级 | 关键文件 | 说明 |
|---|---|---|---|---|
| ~~REVIEW-1~~ | ~~子代理模型可独立配置~~ | ~~🟢 P2~~ | — | **已删除**：不再需要，子代理直接用主代理配置即可 |
| REVIEW-2 | **删除 viz 多文件页面，统一走单 HTML 编辑模式** | 🟢 P2 | [tools.ts](../packages/backend/src/agents/tools.ts), [context.ts](../packages/backend/src/agents/context.ts) | viz 文件（`generate_viz` 多文件模式）写入不走 mapService，无写锁无元数据。彻底删除 viz 多文件生成路径，所有页面统一通过 `edit_html` 单文件编辑。涉及：删除 `generate_viz` 工具、删除 `SINGLE_FILE_INTRO_PROMPT` / `SIMPLE_INTRO_PROMPT` 模式分支（只保留单文件）、清理 `cleanupOrphanVizFiles`、更新系统提示词 |
| REVIEW-3 | **系统提示词瘦身，工具说明下沉到 description** | ⚪ P3 | [context.ts](../packages/backend/src/agents/context.ts) L38-351, [tools.ts](../packages/backend/src/agents/tools.ts) 各工具 description | BASE_SYSTEM_PROMPT 约 350 行，工具使用说明占比大。研究表明超长系统提示词可能导致 LLM 注意力分散。应将详细工具参数说明下沉到各工具的 `description` 字段，系统提示词只保留策略级指导。大规模重构，影响 LLM 行为，需单独评估 |
| REVIEW-4 | **同一轮对话中缓存 bodyContent** | ⚪ P3 | [html-io.ts](../packages/backend/src/agents/html-io.ts), [tools.ts](../packages/backend/src/agents/tools.ts) search_html/read_html_range/edit_html | `readHtmlBodyFromDisk` 每次调用都读磁盘。同一轮对话中多工具可能读同一文件。需引入请求级缓存（key=nodeId+filename），但 edit_html 后缓存需失效。需在 `html-io.ts` 中实现带失效的 `CachedHtmlReader`，在 `createAgentTools` 生命周期内管理 |


## Chat Guidance API 测试偶发失败（ERR_HTTP_HEADERS_SENT）

测试用例：`chat-guidance.test.ts` → `guidance endpoint and chat SSE endpoint don't interfere with each other`
错误：`ERR_HTTP_HEADERS_SENT`（在 headers 已发送后尝试再次写入）
场景：guidance 端点和 chat SSE 端点并发请求时，SSE 响应的 writeHead 被重复调用
状态：偶发，非本次 win_dev 合并引入

## bug修复
这里历史馆里面发现很多只读的操作也都调用了 git，比如说 get node 键、search node 键、search html 前。

只读操作是不需要做git commit的。


## 我想要有一个页面有一个录制的功能
就在在生产环境，点击录制以后，
可以生成一个用于测试的 源数据，llm的respones ，聊天记录
可以产生一个e2e的用例。



## 这里自己想加一个审核子Agent
有的时候发现，比如说出题，有的时候出题会有问题，有两个选项相同。
其实最大的问题是生成动画的时候，生成的动画不太好,所以让 Agent 作为一个子 Agent，上层放一个，注册成一个 Tool。让他反向审核自己生成的审核要求，自己去审核。如果审核得不好就重做，或者基于原来的动画重做，或者在他基础上进行 Edit。
A级的好处就是可以清空上下文，用一个尽量专注的上下文审核。



## electron的客户端网页没有放大缩小功能,就是使用鼠标滚轮放大缩小
但是很奇怪，知识地图，有放大缩小功能。

## 我想给html这种学习页面加一个种状态，就是已经人工审核
大意就是大语言模型产生的内容可能有错，已经人工审核过没错。
对于后面再通过大语言模型修改这个 HTML 的时候，就加个提示问一下用户是不是确认修改？

## 给创建新会话这个功能加一个端到端的用例看护


## 当前的节点引导词其实搞得并不好，但是还没有想清楚怎么来，后面慢慢再想一下
特别是引导词还没有生成的过程中，界面UI应该是怎么呈现？


节点引导词没有完全生成的时候，点击没有用。这里是不是后台可以慢慢的生成引导词，或者没有生成的时候硬编码几个引导词

## 如果用户没有安装git 
历史快捷功能不可用。
里面放git的下载页面，让用户去下载。这里需要拿到git的下载地址。

不可用的时候，用户不点击的时候，鼠标悬停弹出提增框

用户点击就打开浏览器，打开git的下载地址。提示安装完git需要重启工具。这个只在
electron端生效。


## 多端访问 

局域网访问
全局访问

## 状态修改
用户可以通过右键修改节点的 状态，已经掌握...

这里vsistor的状态也需要修改

复制 剪切没有快捷键ctrl c + ctrl  v ctrl  x
Ctrl + x 的时候，原来选择的源节点也没有变灰。

复制，剪切导致知识库变更，这里没有建立git 快照。


第三： 是否可以用那种鼠标拖动着，移动一个节点的位置，比如按照alt 键， 用鼠标拖动，就可以移动一个节点，快移动到某个节点的时候，用那种粘连的连接线，松开就是确定已经粘连那种连接确定， 这个后面先做成一个todo。写到todo.md里面。

## 目前对于一个知识节点已掌握 
这里的规则还不是特别清楚。
1. 考试如果考满分，可以标识已经掌握。
不过用户可以标记状态，把它从没有掌握，修改成未掌握。
用户也可以标记一个知识节点已经掌握。但是一个知识节点有没有掌握比较主观，最好
是用户做了题，让llm标识是否已经掌握。

## 设置里面
有一个
单步生成

单文件生成，

实际单文件生成应该是多步生成，这里需要做一些说明，多步生成会更慢，但是会带有一些动画更加生动。

把单文件生成修改成 多步生成， 说明里面表明 生成会更慢，会带有演示动画

## 编辑模式下，可以移动节点的位置
可以修改他们的父子关系，可以cut  copy这样把一个节点移位置

## 同级节点排序
在编辑模式下，允许用户调整同一父节点下子节点的前后顺序（reorder）。
数据层面：同级节点的渲染顺序由父节点 `node.json` 的 `children` 数组顺序决定（D3 tree layout 按数组顺序从上到下布局）。
当前 `addNode` 只用 `push()` 追加到末尾，无法指定插入位置；也没有修改 `children` 顺序的 API。
需要：后端 reorder API（接受父节点 ID + 新的 children 顺序，写入 `node.json` 持久化）+ 前端交互（拖拽或上移/下移按钮）。

## Alt+拖拽移动节点
在编辑模式下，按住 Alt 键用鼠标拖拽一个节点到目标位置，即可移动节点的父子关系（等价于剪切+粘贴）。
交互设计：Alt+拖拽时节点跟随鼠标，松开时检测目标父节点，执行 moveNode。
需要：前端 D3 拖拽事件处理 + Alt 键检测 + 目标节点碰撞检测 + 后端已有 moveNode API。

## 目前错题本只是一个知识点，没有显示。你看一下显示，你得查一下错题本里面的格式，看看怎么显示比较好  done 


## 去掉所有使用系统的配置，默认就是默认的 LLM 配置，以后的 LlM 只能由用户配置。-- done 
里面所有使用系统默认配置的llm的逻辑都去掉。

界面的功能也需要一些前置提配，比如当用户没有配置llm的时候，消息 聊天框直接就用发了，让用户去配置llm，这里你还需要看一些其它的地方。
代码里面只能用一个用户配置的llm，当然将来可能这个llm配置会是系统配置的，但是代码也需要保持大家用同样的逻辑，系统配置的llm也是一个配置，在代码层面，用户的llm配置与系统的llm配置都是 llm配置，明白吗。




## 1. 新建知识节点时，地图分类不明确，容易分错2. 需要系统提示词：分类不明确时反问用户


## 看看如何把连接改成 HTTPS


## 去掉一下服务器上的账号密码吧 -- done

## 工程重命名 -- done
把整个项目叫 KnowledgeWorld, 不再叫 study ai agent，不管是工程名字，还是显示到页面啥的。
搜索一下，都有哪些需要修改，包括 git 工程，显示，文件夹等。

## 手机端有bug -- done
对话修改了或者添加了地图节点以后，地图节点不刷新。
先分析一下，再构建用例看看分析的原因对不对，再想解决方案
这个是偶发的。

## bug -- done
这里手机端让 type 也做成两个一排，但是没让 PC 浏览器做成两个一排啊。这里肯定改过了，PC 浏览器的标签页也变成了两个一行成多行，PC 浏览器也要只有一行。


## 引导词专项，已经设计文档，需要在里面挑出来哪些需要先做的。


## 去掉设置里面 -- done 
使用系统默认llm
多步生成


## bug  -- done 
聊天框正在生成消息的时候，如果拖动浏览器的标签页，就会crash

Rendered more hooks than during the previous render.
Error: Rendered more hooks than during the previous render.
    at updateWorkInProgressHook (http://192.168.3.68:5173/node_modules/.vite/deps/react-dom_client.js?v=9bffd317:5792:19)
    at updateCallback (http://192.168.3.68:5173/node_modules/.vite/deps/react-dom_client.js?v=9bffd317:6516:20)
    at Object.useCallback (http://192.168.3.68:5173/node_modules/.vite/deps/react-dom_client.js?v=9bffd317:18936:18)
    at exports.useCallback (http://192.168.3.68:5173/node_modules/.vite/deps/chunk-PAE2P343.js?v=9bffd317:904:36)
    at Layout (http://192.168.3.68:5173/src/components/Layout/Layout.tsx:846:34)
    at Object.react_stack_bottom_frame (http://192.168.3.68:5173/node_modules/.vite/deps/react-dom_client.js?v=9bffd317:18509:20)
    at renderWithHooks (http://192.168.3.68:5173/node_modules/.vite/deps/react-dom_client.js?v=9bffd317:5654:24)
    at updateFunctionComponent (http://192.168.3.68:5173/node_modules/.vite/deps/react-dom_client.js?v=9bffd317:7475:21)
    at beginWork (http://192.168.3.68:5173/node_modules/.vite/deps/react-dom_client.js?v=9bffd317:8525:20)
    at runWithFiberInDEV (http://192.168.3.68:5173/node_modules/.vite/deps/react-dom_client.js?v=9bffd317:997:72)

## ui
把 知识节点 +- 号弄到右边。表示展开或者收缩它的子节点

在左边也有一个+号，表明向上展一级，只展示它的父节点，把它父节点作为根节点，聚焦。

# 全项目待办事项总表

> 生成日期：2026-06-03
> 来源：扫描 docs/ + plan/ 下所有文档，逐项对照代码验证实现状态
> 优先级说明：🔴 P0=必须尽快做（安全/稳定性） 🟠 P1=重要（功能缺口） 🟡 P2=有价值 🟢 P3=远期规划

---

## 🔴 P0 — 安全与稳定性（应立即修复）

| # | 项 | 文档来源 | 当前状态 | 说明 |
|---|---|---|---|---|
| P0-1 | **HTML 注入/XSS 防护** | [文件操作安全设计](../docs/安全设计/文件操作安全设计.md) §5, [已有安全问题](../docs/安全设计/已有安全问题.md) §5 | ❌ 未实现 | `generate_page` / `create_node` 写入 LLM 生成的 HTML 无 sanitize/CSP。`buildHtmlDocument` 直接拼接。方案：DOMPurify + CSP `script-src 'none'` 响应头。**面向小学生，存储型 XSS 风险极高** |
| P0-2 | **总工具调用次数上限** | [已有安全问题](../docs/安全设计/已有安全问题.md) §7, [文件操作安全设计](../docs/安全设计/文件操作安全设计.md) §9 | ✅ 已实现 | `ToolCallLimiter` 类（`tool-call-limiter.ts`），`MAX_TOOL_CALLS=20` 硬计数器，集成到 `wrapTool.ts`，超限时工具返回拒绝结果 |
| P0-3 | **并发竞态修复** | [并发问题](./agent-core/并发问题.md), [00-项目任务跟踪总览](./任务跟踪/00-项目任务跟踪总览.md) §4.2A | ✅ 已修复 | `tool-queue.ts` 已实现串行队列（enqueue 链式 Promise），不再 Promise.all 并发执行 |

---

## 🟠 P1 — 安全加固

| # | 项 | 文档来源 | 当前状态 | 说明 |
|---|---|---|---|---|
| P1-1 | **节点/页面数量限制** | [已有安全问题](../docs/安全设计/已有安全问题.md) §9, [03-安全与完整性约束](../docs/数据schema设计/03-安全与完整性约束.md) §2.4 | ✅ 已实现 | `MAX_NODE_COUNT=500` + `MAX_PAGE_COUNT=100`，create_node/update_node 中检查 |
| P1-2 | **新工具安全审查流程** | [文件操作安全设计](../docs/安全设计/文件操作安全设计.md) §5, [已有安全问题](../docs/安全设计/已有安全问题.md) §10 | ❌ 未实现 | 无白名单机制，新增 Tool 只需在 `createAgentTools` 添加即可上线。方案：工具注册白名单 + 安全审查 checklist |
| P1-3 | **CI 检查 child_process/exec** | [已有安全问题](../docs/安全设计/已有安全问题.md) §11, [文件操作安全设计](../docs/安全设计/文件操作安全设计.md) §1 | ❌ 未实现 | 无自动化防护阻止未来引入危险调用。方案：ESLint `no-restricted-imports` + CI grep 检查 |
| P1-4 | **Guard 规则缺口 — add_relation 10条上限** | [06-护栏与策略](../docs/核心agent设计/06-护栏与策略.md) §4.4, [小问题跟踪](./小问题跟踪.md) GUARD-1 | ❌ 未实现 | `guardAddRelation` 直接返回 `{ allowed: true }`，不检查每节点关联数上限。文档要求每节点≤10条。注释说"tool execute 中检查"但实际也未实现 |
| P1-5 | **Guard 规则缺口 — update_node tag 上限** | [06-护栏与策略](../docs/核心agent设计/06-护栏与策略.md) §4.5, [小问题跟踪](./小问题跟踪.md) GUARD-2 | ✅ 已实现 | `MAX_TAGS_PER_NODE=10` 常量在 guard.ts，update_node 工具执行中检查标签总数，超限返回错误 |
| P1-6 | **Guard 规则缺口 — unvisited 不允许写 mastery** | [06-护栏与策略](../docs/核心agent设计/06-护栏与策略.md) §4.3, [小问题跟踪](./小问题跟踪.md) GUARD-3 | ✅ 已实现 | update_mastery 工具执行中检查 node.status，unvisited 节点拒绝写入并提示先 update_status |

---

## 🟠 P1 — 代码 Bug

| # | 项 | 文档来源 | 当前状态 | 说明 |
|---|---|---|---|---|
| BUG-1 | **MAP_DIRTY_TOOLS 缺少 merge_nodes, add_intermediate_node** | [04-Agent核心流程](../docs/核心agent设计/04-Agent核心流程.md), [小问题跟踪](./小问题跟踪.md) BUG-1 | ❌ 未修复 | `context.ts` 正确包含但 `agent-flow.ts` 遗漏。merge_nodes/add_intermediate_node 执行后地图不刷新 |
| BUG-2 | **V3 主页面优先级不一致** | [数据模型V3](../docs/数据schema设计/数据模型与Schema.md) §3.4, [小问题跟踪](./小问题跟踪.md) BUG-2 | ❌ 未修复 | 文档规定 `html_files[0]` > `{nodeId}.html` > 字母序，代码实际用 `{nodeId}.html` > 字母序 |
| BUG-3 | **mastered 状态检查跨 session 失效** | [06-护栏与策略](../docs/核心agent设计/06-护栏与策略.md), [小问题跟踪](./小问题跟踪.md) BUG-3 | ❌ 未修复 | Guard 只看当前 session 的 tool calls，不查 `actions.jsonl` 历史记录。跨 session 的 quiz 无法被认可 |

---

## 🟠 P1 — 功能缺口（MVP/V2 核心）

| # | 项 | 文档来源 | 当前状态 | 前置依赖 | 说明 |
|---|---|---|---|---|---|
| FEAT-1 | **复习提醒机制** | [产品构想文档](../docs/产品构想文档.md) §6, [实现计划](../docs/实现计划.md) V2 | ❌ 未实现 | actions.jsonl 已有 | need_review 状态存在但无触发逻辑。文档要求：前端检查 actions.jsonl，3/7/15天阈值 → 标记 need_review → AI 提醒 |
| FEAT-2 | **考试评估 API（quiz-evaluate）** | [考试功能设计](../docs/UI功能设计/考试功能设计.md) | ❌ 未实现 | quiz-result API ✅ | `POST /api/quiz-evaluate/:userId/:nodeId/:htmlFile` 路由不存在。当前只有 quiz-result（记分），无 LLM 评估+诊断闭环。前端 `onSubmitAnswers` 收到 payload 后无后端可调 |
| FEAT-3 | **recent_actions 从文件读取** | [01-上下文设计](../docs/核心agent设计/01-上下文设计.md), [小问题跟踪](./小问题跟踪.md) FEAT-8 | ✅ 已实现 | `readRecentActions` 函数读取 actions.jsonl 最后 10 条记录，集成到 buildAgentContext |
| FEAT-4 | **mastery.json 量化字段扩展** | [考试功能设计](../docs/UI功能设计/考试功能设计.md) §3.2 | ❌ 未实现 | 数据迁移机制已就绪 | 新增 quiz_count/latest_score/avg_score/weak_concepts/last_quiz_at 字段。需要 V2→V3 migrator |
| FEAT-5 | **Git 版本管理（自动 daily commit）** | [产品构想文档](../docs/产品构想文档.md) §4.3, [实现计划](../docs/实现计划.md) V2 | ⚠️ 部分 | simple-git ✅, autoCommit ✅, 每日定时 ❌ | `git-state-service.ts` 有 autoCommit 但没有每日 23:00 定时任务。目前 autoCommit 在每次 tool call 和对话前后触发，不是按天 |

---

## 🟡 P2 — 有价值的功能

| # | 项 | 文档来源 | 当前状态 | 前置依赖 | 说明 |
|---|---|---|---|---|---|
| P2-0 | **错题本展示页面** | 产品需求 | ❌ 未实现 | wrongbook.json 数据 ✅, page:wrongbook 节点类型 ✅ | 错题本目前只是一个 `page:wrongbook` 节点，`wrongbook.json` 中有完整的错题聚合数据（按 concept 分组、wrong_records、wrong_count、status 等），但用户在前端只能看到一个节点，无法查看内容。需要：生成 HTML 展示页（类似考试页面的 PageViewer），展示每个 concept 的错题记录、解析、累计错误次数、状态（active/cleared），并提供复习入口 |
| P2-1 | **_tmp/ 临时文件 24h 自动清理** | [03-安全与完整性约束](../docs/数据schema设计/03-安全与完整性约束.md) §6.1, [小问题跟踪](./小问题跟踪.md) FEAT-6 | ✅ 已实现 | tmp-cleanup-service.ts，启动时+每小时定时清理，24h 过期，13 个测试 |
| P2-2 | **chat session 自动归档** | [小问题跟踪](./小问题跟踪.md) FEAT-7 | ⚠️ 常量已有 | ChatService ✅ | `>=100 消息自动归档` 常量存在，但不确定是否实际触发。需验证 |
| P2-3 | **Trace 读取 API** | [07-可观测性设计](../docs/核心agent设计/07-可观测性设计.md) §6.3, [小问题跟踪](./小问题跟踪.md) FEAT-9 | ✅ 已实现 | `GET /api/traces/:userId/:traceId` 路由，trace-routes.ts，含 userId/traceId 校验 |
| P2-4 | **Debug 快照模式（?debug=true）** | [07-可观测性设计](../docs/核心agent设计/07-可观测性设计.md) §4 | ❌ 未实现 | trace 基础设施 ✅ | 非调试模式只记录摘要（hash + length），debug 模式应记录完整 system prompt + LLM 原始响应 |
| P2-5 | **事后审计 Layer 3** | [06-护栏与策略](../docs/核心agent设计/06-护栏与策略.md) §7, [小问题跟踪](./小问题跟踪.md) FEAT-5 | ❌ 未实现 | trace 事件类型定义 ✅ | audit 事件类型在 trace 中定义但无审计逻辑。规则：>3 rejected 标 warning、全 error 标 error、快速 mastery 标 warning |
| P2-6 | **前端会话管理 UI 完善** | [00-项目任务跟踪总览](./任务跟踪/00-项目任务跟踪总览.md) §3.2 | ⚠️ 部分 | SessionList 组件 ✅, 后端 API ✅ | SessionList 组件已存在但功能可能不完整。需验证：创建/切换/归档 UI 是否全部就绪 |
| P2-7 | **前端 UI 状态持久化** | [前端UI状态持久化设计](../docs/UI功能设计/前端UI状态持久化设计.md) | ⚠️ 部分 | usePersistedState hook ✅ | Hook 已实现。Layout 中 chatWidth/chatCollapsed/tabs/activeTabId/selectedNodeId 已使用。**未完成**：KnowledgeMap 中 focusNodeId、collapsedNodeIds、zoomTransform 的持久化 |
| P2-8 | **垃圾箱/收件箱管理 UI** | [00-项目任务跟踪总览](./任务跟踪/00-项目任务跟踪总览.md) §3.2 | ❌ 未实现 | 后端 moveToTrash/restoreFromTrash ✅ | 前端无入口。无删除/恢复/浏览回收站 UI |
| P2-9 | **节点删除 UI** | [00-项目任务跟踪总览](./任务跟踪/00-项目任务跟踪总览.md) §3.2 | ❌ 未实现 | delete_node tool ✅, moveToTrash ✅ | 无前端删除/移入垃圾箱操作 |
| P2-10 | **页面删除/管理 UI** | [00-项目任务跟踪总览](./任务跟踪/00-项目任务跟踪总览.md) §3.2 | ❌ 未实现 | 后端 API ✅ | 无前端管理已生成页面的入口 |
| P2-11 | **内容安全 API 替代关键词黑名单** | [06-护栏与策略](../docs/核心agent设计/06-护栏与策略.md) §4.6 | ❌ 未实现 | 关键词黑名单 ✅ | 当前仅 3 个硬编码关键词（自杀/暴力/色情），V2 应接入内容安全 API |
| P2-12 | **Node/页面总数统计** | [03-安全与完整性约束](../docs/数据schema设计/03-安全与完整性约束.md) §2.4 | ✅ 已实现 | `GET /api/map/:userId/stats` 返回 nodeCount/pageCount/nodesByStatus |

---

## 🟡 P2 — 架构演进

| # | 项 | 文档来源 | 当前状态 | 前置依赖 | 说明 |
|---|---|---|---|---|---|
| ARCH-1 | **介绍页生成架构迁移（多文件→单文件）** | [介绍页生成架构](../docs/数据schema设计/介绍页生成架构-从多文件分离到单文件多步编辑.md) | ⚠️ 设计完成，代码部分就绪 | edit_html tool ✅, plan_intro_page/generate_viz/create_intro_page ✅ | 三步工具已实现，edit_html 已实现。**待做**：(1) generate_viz → edit_html 迁移 (2) cleanupOrphanVizFiles 废弃 (3) System Prompt 切换 (4) Playwright HTML 校验完善 |
| ARCH-2 | **桌面端 IPC → HTTP 架构迁移** | [多端访问](../docs/架构/多端访问.md) Phase 1 | ✅ 已实现 | Transport 抽象 ✅, DeploymentModeContext ✅ | Electron fork 独立 Fastify 子进程，前端改用 HttpTransport(baseUrl)，支持 LAN 访问。后端 createApp() 共用，backend-process.ts 生命周期管理，desktop-ipc.ts 桌面专属 IPC |
| ARCH-3 | **中继服务器（远程访问）** | [多端访问](../docs/架构/多端访问.md) Phase 2-3 | ⏳ 未开始 | Phase 1 (ARCH-2) | PC 主动连中继，手机通过中继访问。配对码认证 + WebSocket 透传。完全未开始 |
| ARCH-4 | **maxToolRoundtrips 提升到 2+** | [00-项目任务跟踪总览](./任务跟踪/00-项目任务跟踪总览.md) §4.2A | ❌ 未实现 | — | 当前 maxSteps=30 允许多轮，但 AI SDK 的 tool 循环行为需确认。让 AI 能"观察→决策→再行动" |

---

## 🟢 P3 — V2/V3 远期功能

| # | 项 | 文档来源 | 当前状态 | 前置依赖 | 说明 |
|---|---|---|---|---|---|
| V2-1 | **JWT 认证 + 多用户隔离** | [产品构想文档](../docs/产品构想文档.md) §4.1, [实现计划](../docs/实现计划.md) V2 | ❌ 未实现 | — | 当前硬编码 userId="default"。完整认证体系 |
| V2-2 | **profile.json 学生画像** | [数据模型与Schema](../docs/数据schema设计/数据模型与Schema.md), [小问题跟踪](./小问题跟踪.md) FEAT-4 | ❌ 未实现 | — | grade/effective_explanations/struggle_topics 等。AI 不知道学生年级/弱点 |
| V2-3 | **复习提示 UI** | [实现计划](../docs/实现计划.md) V2 | ❌ 未实现 | FEAT-1 (复习触发逻辑) | 阈值触发+AI 表单的完整 UI 闭环 |
| V2-4 | **Debug 面板** | [07-可观测性设计](../docs/核心agent设计/07-可观测性设计.md) §6.2, [00-项目任务跟踪总览](./任务跟踪/00-项目任务跟踪总览.md) §3.2 | ❌ 未实现 | P2-3 (Trace API) | trace 查看 / 工具手动执行 / 对话重放 UI |
| V2-5 | **共享知识节点 Phase A（文件导出/导入）** | [共享知识节点](../docs/内容设计/共享知识节点.md) | ⚠️ 后端大部分就绪 | ImportModal ✅, share-service ✅, share routes ✅ | 后端 API + 服务层 + schema 已实现。**前端 ImportModal 已实现**。需验证导出入UI接线是否完整（KnowledgeMap 右键菜单 + LeftSidebar 导入按钮） |
| V2-6 | **共享知识节点 Phase B（服务端共享）** | [共享知识节点](../docs/内容设计/共享知识节点.md) | ❌ 未实现 | Phase A ✅ | 在线共享目录 + 一键 fork |
| V3-1 | **知识地图手动编辑 UI（拖拽）** | [产品构想文档](../docs/产品构想文档.md) §3.1, [实现计划](../docs/实现计划.md) V3 | ❌ 未实现 | — | 拖拽节点、添加/删除节点 |
| V3-2 | **版本回溯 UI** | [产品构想文档](../docs/产品构想文档.md) §4.3, [版本历史功能方案](./历史版本功能/版本历史功能方案.md) | ❌ 未实现 | Git autoCommit ✅, 快照回退方案已设计 | 历史管理面板 + 回退确认 + 只读预览。Phase 1-4 设计已完成，待实施 |
| V3-3 | **更智能的复习策略** | [实现计划](../docs/实现计划.md) V3 | ❌ 未实现 | mastery 量化字段 (FEAT-4) | AI 根据掌握程度动态调整复习 |
| V3-4 | **学习数据统计分析** | [实现计划](../docs/实现计划.md) V3 | ❌ 未实现 | — | 学习分析仪表盘 |

---

## 🟢 P3 — 测试补全

| # | 项 | 文档来源 | 当前状态 | 说明 |
|---|---|---|---|---|
| TEST-1 | **API Integration 9 个核心场景** | [完整可自动测试计划](./完整可自动化测试/完整可自动测试计划.md), [00-项目任务跟踪总览](./任务跟踪/00-项目任务跟踪总览.md) §6 | ❌ 基础设施就绪但场景未写 | mock-llm.ts + sse-helpers.ts + test-context.ts 存在。缺失：纯对话、创建节点、更新状态、Guard拦截、生成页面、LoopBreaker、LLM失败重试、record_progress静默、quiz-result非对话上报 |
| TEST-2 | **X-Test-Mock-LLM 请求级注入** | [完整可自动测试计划](./完整可自动化测试/完整可自动测试计划.md) | ❌ 未实现 | 通过 HTTP header `X-Test-Mock-LLM: {presetId}` 注入 mock，让 HTTP 端到端测试成为可能 |
| TEST-3 | **前端 api.ts 可注入 fetch** | [完整可自动测试计划](./完整可自动化测试/完整可自动测试计划.md), [00-项目任务跟踪总览](./任务跟踪/00-项目任务跟踪总览.md) §6.2 | ❌ 未实现 | `apiSendMessage` 硬编码全局 fetch，无法在测试中 mock。需改为 `apiSendMessage(..., fetchFn?)` |
| TEST-4 | **前端组件测试（ToolResultCard/ChatPanel/KnowledgeMap/SettingsPanel）** | [00-项目任务跟踪总览](./任务跟踪/00-项目任务跟踪总览.md) §6.2 | ❌ 极少 | 仅 api.test.ts（SSE 解析）。无组件渲染测试 |

---

## 🔵 小优化 / 体验改进

| # | 项 | 来源 | 说明 |
|---|---|---|---|
| UX-1 | **知识地图"回到选中节点"按钮** | [小问题跟踪](./小问题跟踪.md) | 类似地图软件的归位图标。无选中节点时回到根节点中心 |
| UX-2 | **右键"已掌握"标记** | [小问题跟踪](./小问题跟踪.md) | 在知识节点右键弹出"已掌握"，用户自己标识 |
| UX-3 | **地图树深度配置改为用户可配置** | [小问题跟踪](./小问题跟踪.md) | 当前写死在代码里。改为建议性质的用户配置项 |
| UX-4 | **LLM 配置连通性测试 bug（GLM 报错）** | [小问题跟踪](./小问题跟踪.md) | GLM 可实际运行但配置页面测试连通性时报错 |
| UX-5 | **Agent 运行限制改为可配置** | [小问题跟踪](./小问题跟踪.md) | maxSteps/CREATE_NODE_LIMIT/maxConsecutiveSameTool 硬编码为 30，应抽到配置 |
| UX-6 | **动画反馈提示（"动画有bug可在聊天框反馈"）** | [动画_示意图](../docs/内容设计/动画_示意图.md), 核心提示词 | HTML 页面中 feedback-hint 样式已在 buildHtmlDocument 中实现。**需确认提示词是否引导 LLM 展示此提示** |
| UX-7 | **子节点过多时 AI 建议合并/增加中间节点** | [小问题跟踪](./小问题跟踪.md) | 如节点下 >12 个子节点，让 AI 提示合并或增加中间节点 |

---

## 🟣 文档同步（偏差修复）

| # | 项 | 来源 | 说明 |
|---|---|---|---|
| DOC-1 | **更新实现计划.md** — Stage 5 状态过时 | [01-待办行动项](./任务跟踪/01-待办行动项.md) D1 | config API + 设置面板 + quiz API 已完成，端到端测试仍不足 |
| DOC-2 | **更新详细设计文档.md** — API 列表不完整 | [01-待办行动项](./任务跟踪/01-待办行动项.md) D2 | 缺多会话管理 API、quiz-result API、test-llm API、share API |
| DOC-3 | **更新产品构想文档.md** — "学习页面 MVP不实现" 已过时 | [01-待办行动项](./任务跟踪/01-待办行动项.md) D5 | generate_page + PageViewer + TabBar 已在 MVP 实现 |
| DOC-4 | **更新 03-安全与完整性约束.md** — "Path Guard 未实现" 已过时 | [01-待办行动项](./任务跟踪/01-待办行动项.md) D6 | path-guard.ts 已完整实现（41 测试用例） |
| DOC-5 | **更新详细设计文档.md** — 数据更新时机描述过时 | [01-待办行动项](./任务跟踪/01-待办行动项.md) D3 | Tool calling 下即时写入，非 batch |
| DOC-6 | **更新编程语言调研.md** — Bun/LangChain/目录结构 与实际不符 | [01-待办行动项](./任务跟踪/01-待办行动项.md) D8-D10 | 全面过时 |

---

## 优先级建议总结

**如果不知道该做啥，按以下顺序**：

1. **🔴 P0-1 HTML/XSS 防护** — 最紧急，面向小学生产品，安全不能等
2. **🔴 P0-2 总工具调用上限** — 防资源耗尽，改动小（加个计数器）
3. **🟠 P1-4/5/6 Guard 规则补全** — 3 个 Guard 缺口，改动均很小，文档已设计好
4. **🟠 BUG-1/2/3 代码 Bug** — 修复成本低，影响功能正确性
5. **🟠 FEAT-3 recent_actions 从文件读** — 一天工作量，显著提升 AI 上下文质量
6. **🟠 FEAT-2 考试评估 API** — 核心教育闭环，已有详细设计
7. **🟠 FEAT-1 复习提醒机制** — V2 核心功能
8. **🟡 P2-7 UI 状态持久化补全** — 体验改善，剩余工作量不大
9. **🟡 P2-3 Trace 读取 API** — 解锁调试能力
10. **其他按需**



## 小功能
对于有介绍页面的节点，鼠标双击可以打开页面

## 聊天框里面，我记得是流式的生成，可以实时显示，但是目前效果变成了一次吐出来回答。需要你debug一下。

## Windows 安装包 node_modules 体积审计（2026-07-06）

> 来源：[Windows发布前测试指南](../docs/发布前测试/Windows发布前测试指南.md) 安全审计 → 安装路径 `D:\tmp\install\KnowledgeWorld`

安装包安全审计结论：**源码/API Key/设计文档均未泄露**（asar 内只有编译产物，0 个 .ts/.map/.env/docs/plan，0 个硬编码密钥，预设供应商 base_url 模板不算泄露）。

但发现一个**体积问题**（非安全问题）：

- `resources/node_modules/` 体积 **61MB**，远大于 `app.asar` 的 1.4MB
- backend 子进程读 node_modules 是硬性需要（CLAUDE.md 红线：纯 Node 子进程读不到 asar 内文件），所以 node_modules 必须放 asar 外
- 但 61MB 里很可能**混入了 devDependencies**（测试框架、类型定义、构建工具等非生产依赖），属于体积浪费

**已确认的 dev 泄露**（用 `scripts/audit-packaged-app.mjs` 扫描安装目录确认）：
- `tsx` 0.5MB — backend + electron 的 devDependency（TypeScript 运行器），backend.js bundle 中无 `require("tsx")`，运行时不用，纯浪费
- `chai` 0.4MB — 测试断言库，backend.js 中 "chai" 全是 simple-git 的 `_chain` 变量名子串误匹配，无真引用
- 1 个 `json-schema-traverse\spec\index.spec.js` — 第三方包（zod 间接依赖）自带的测试文件

**待做**：
1. 对比 `packages/backend/package.json` 的 `dependencies`（生产）vs `devDependencies`（开发），列出被打进安装包的 dev 依赖
2. 检查 electron-builder.yml 的 `files` / `extraResources` 配置，确认 node_modules 是整包复制还是有过滤
3. 如果确认混入 dev 依赖：方案是打包前 `npm prune --production` 或在 electron-builder.yml 加 `node_modules` 过滤规则（排除 `*.test.*`、`*.md`、`__tests__`、`*.d.ts` 等）
4. 已固化泄露扫描脚本：[scripts/audit-packaged-app.mjs](../scripts/audit-packaged-app.mjs)，其中 `--check-dev-deps` 模式会自动扫描疑似 devDependencies（按典型 dev 包名模式 + .d.ts/.test. 文件标记）。体积审计可复用此脚本

**注意**：node_modules 是 hoisted monorepo 结构（electron-builder.yml 注释说 `npmRebuild: false` + workspace hoisted），prune 时要小心不要误删 backend 运行时依赖。先做审计确认，再决定是否改打包流程。

---

### ✅ 已实施（2026-07-06）

深入调研后推翻了"只能省 0.9MB"的初判——**真实可省 ~44.8MB**。详见 [plan/tmp/2026-07-06-node-modules-dead-weight.md](../plan/tmp/2026-07-06-node-modules-dead-weight.md)。

**根因**：electron-builder.yml 用**黑名单模式**（`from: node_modules` + `**/*` + 逐个 `!排除` dev 包），只挡住了纯 dev 工具（typescript/vite/vitest/esbuild/playwright/@types/...），却漏掉了**被 esbuild bundle 内联的生产依赖**（react-dom 7MB / katex 3.2MB / ai 2.8MB / zod 1.5MB / d3 / lodash / @ai-sdk/* / @fastify/* ...）——它们的代码已被内联进 `backend.js`/`main.cjs`，node_modules 里的副本是死重。运行时实验铁证：清空 node_modules 后 backend.js 照常启动监听 3001。

**真运行时需要的 node_modules 子树**（从 esbuild `external` 清单递归 `dependencies` 算出）：仅 `electron-updater` + 间接依赖，共 16 个包 / ~1.7MB。

**已做的改动**：
1. [electron-builder.yml](../packages/electron/electron-builder.yml) — node_modules 段黑名单改 **16 包白名单**（46.5MB → ~1.7MB）
2. [scripts/check-node-modules-consistency.mjs](../scripts/check-node-modules-consistency.mjs) — 新建一致性检查脚本，两种模式：默认配置静态比对（快）、`--packaged <dir>` 产物比对（重）、`--print-whitelist` 生成白名单片段
3. [scripts/test.mjs](../scripts/test.mjs) — 加 `audit` 套件，挂进 `smoke`（每次提交跑配置静态比对）
4. [scripts/verify-packaged-app.sh](../scripts/verify-packaged-app.sh) — 加 `--packaged` 产物比对检查（打包后跑）
5. [CLAUDE.md](../CLAUDE.md) — Electron 打包红线加「node_modules 白名单必须与 esbuild external 一致」规则

**验证状态**：配置静态比对 `ALL CONSISTENT`；audit 套件 PASS。产物比对需重新打包后跑 `verify-packaged-app.sh`（仅 macOS）—— Windows 上可手动改名实验复测。

**已知边界**：`@knowledge-world/shared` 在 `--packaged` 模式下会被报为死重（esbuild 已内联），但它是 workspace 包、通过单独 extraResources 条目复制供 Node ESM resolver 解析 bare specifier——保留复制，warn 可忽略。
