# 修复：html_filename 带 .html 后缀导致节点点不开

## Context（为什么改）

生产环境（180.76.60.240:5173，dataDir=`/root/project/knowledge_map/data`）用户创建节点
`science-stevenson-replace-sun-intro`（标签"史蒂文森2-18替换太阳的影响"）后，点击节点
打不开，前端请求 `/api/pages/default/{nodeId}/stevenson-replace-sun.html.html` 返回
`400 {"error":"Invalid fileName format"}`。

### 现场证据
- 磁盘文件：`/root/project/knowledge_map/data/default/nodes/science-stevenson-replace-sun-intro/stevenson-replace-sun.html.html`（50KB，有内容，文件名带双 `.html` 后缀）
- node.json：`html_files: ["stevenson-replace-sun.html.html"]`
- 后端 [pages.ts:8](packages/backend/src/routes/pages.ts#L8) `ROOT_FILE_NAME_REGEX = /^[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/` 不允许第二个 `.`，返回 400
- 正常节点 `science-sirius-replace-sun-intro` 文件名 `science-sirius-replace-sun-intro.html` → 200

### 根因
[tools.ts](packages/backend/src/agents/tools.ts) 有 7 处 `+ ".html"` 拼接：
- L1314, L1321, L1348（add_node 工具）
- L2342, L2391（edit_html 工具）
- L2508（merge_nodes 工具）
- L2614（add_intermediate_node 工具）

写法都是 `(args.html_filename || args.node_id) + ".html"`。
当 LLM 传入的 `html_filename` 已带 `.html` 后缀（如 `"stevenson-replace-sun.html"`），
代码不做去重，再 `+ ".html"` → `stevenson-replace-sun.html.html`，写入磁盘 + 记入
`html_files` + 返回给前端。前端 [Layout.tsx:517](packages/frontend/src/components/Layout/Layout.tsx#L517)
直接用 `html_file` 拼 URL，不清洗 → 400。

LLM 工具描述（tools.ts:389/611/1197）写的是"HTML文件名（语义化），如 fraction-exercise"，
意图是传不带后缀的语义名，但没强制约束，LLM 偶尔会带后缀。

## 改动清单

### 1. 抽统一的文件名规范化函数（核心修复）
在 [tools.ts](packages/backend/src/agents/tools.ts) 顶部（或附近 util）新增纯函数：
```typescript
/** 把 LLM 传入的 html_filename 规范化为合法的 .html 文件名。
 *  - 去除已有 .html/.htm 后缀（防 "x.html" → "x.html.html"）
 *  - 空值 fallback 到 nodeId
 *  - 去掉路径分隔符、非法字符，保留 [a-zA-Z0-9_-]
 *  - 保证最终以 .html 结尾
 */
function normalizeHtmlFileName(raw: string | undefined, nodeId: string): string { ... }
```
把 7 处 `(args.html_filename || args.xxx_id) + ".html"` 全部替换为
`normalizeHtmlFileName(args.html_filename, args.xxx_id)`。

### 2. TDD：先写失败测试
在 `packages/backend/src/agents/` 下新建 `tools-html-filename.test.ts`，
覆盖：
- `html_filename = "stevenson-replace-sun.html"` → 不应产出 `x.html.html`，应为 `stevenson-replace-sun.html`
- `html_filename = "fraction-exercise"`（无后缀）→ `fraction-exercise.html`（原行为不变）
- `html_filename = undefined` → fallback `nodeId.html`
- `html_filename = "weird/name"` → 去掉 `/`（路径穿越防护）
- `html_filename = ""` → fallback `nodeId.html`

由于函数是纯函数且 7 处都调它，单测函数本身即可复现 bug。

### 3. 生产数据修复（手动，需用户确认）
当前生产那个节点磁盘文件 + node.json + map.json 三处都记的
`stevenson-replace-sun.html.html`。代码修复后新节点不会再出问题，但**这个已坏节点
需要单独修数据**才能打开。方案（待用户确认是否执行）：
- 重命名磁盘文件 `stevenson-replace-sun.html.html` → `stevenson-replace-sun.html`
- 改 node.json 的 `html_files[0]`
- 改 map.json 该节点 `html_files[0]`、`html_file`

或：在生产 backend 上跑一个一次性修复脚本。

## 关键文件
- `packages/backend/src/agents/tools.ts`（7 处拼接，主修改）
- `packages/backend/src/agents/tools-html-filename.test.ts`（新建测试）
- 生产：`/root/project/knowledge_map/data/default/nodes/science-stevenson-replace-sun-intro/`（数据修复）

## 验证步骤
1. `cd packages/backend && npm test -- tools-html-filename`（新测试先红后绿）
2. `npm run build`（全量编译）
3. `node scripts/test.mjs smoke`（提交前 smoke）
4. 手动：本地起服务，用 LLM 传带后缀的 html_filename 创建节点，确认点得开
5. 生产数据修复后：curl `http://180.76.60.240:5173/api/pages/default/science-stevenson-replace-sun-intro/stevenson-replace-sun.html` 应 200

## 不改的部分
- 后端 pages.ts 的正则**不动**（它是对的，拦截非法文件名是安全职责）
- 前端 Layout.tsx **不动**（前端不该承担文件名清洗，应在源头保证数据合法）
- 工具描述文案可选微调，但不依赖它（LLM 行为不可靠，代码必须防御）
