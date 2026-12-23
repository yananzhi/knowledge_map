# Markdown Test

专用 Markdown 渲染回归测试集。把多套开源标准 Markdown 测试语料（裸 Markdown + 期望 HTML）喂给笔记编辑器真实的 Markdown → BlockNote 转换链路，检查渲染语义是否正常。

## 运行

```bash
# 专用入口（推荐）
node scripts/test.mjs markdown-test

# 等价的前端 workspace 命令
npm run test:markdown -w @knowledge-world/frontend

# 直跑 vitest
cd packages/frontend
npx vitest run src/markdown-test/markdown-test.test.tsx
```

调试时可缩小范围：

```bash
# 只看某个数据集：commonmark | gfm-spec | gfm-extensions | markdown-it | markdown-test-1.0
KW_MARKDOWN_TEST_DATASET=commonmark npx vitest run src/markdown-test/markdown-test.test.tsx

# 按用例 id / section 过滤（子串匹配）
KW_MARKDOWN_TEST_FILTER="Setext headings" npx vitest run src/markdown-test/markdown-test.test.tsx

# 每组最多展示多少个未登记失败
KW_MARKDOWN_TEST_MAX_FAILURES=40 npx vitest run src/markdown-test/markdown-test.test.tsx
```

该套件耗时约 20 秒，已登记在 `scripts/full.manifest.json` 的 frontend 列表中：`pre-commit` 不跑，`full` / `frontend` / 独立 `markdown-test` 入口会跑。

## 数据集（`datasets/`）

| 目录 | 来源 | 说明 |
|---|---|---|
| `commonmark/spec.json` | https://spec.commonmark.org/0.31.2/spec.json （仓库 https://github.com/commonmark/commonmark-spec ） | CommonMark 0.31.2 官方 652 条示例（CC-BY-SA 4.0） |
| `gfm/spec.txt` | https://github.com/github/cmark-gfm/blob/master/test/spec.txt | GFM 0.29 规范示例（含 `example autolink` 等扩展标记；`→` 按 cmark-gfm 约定还原为 Tab） |
| `gfm/extensions.txt` | https://github.com/github/cmark-gfm/blob/master/test/extensions.txt | GFM 扩展（表格、删除线、自动链接字面量、task list、脚注等） |
| `markdown-it/commonmark/good.txt`、`spec.txt` | https://github.com/markdown-it/markdown-it/tree/master/test/fixtures | markdown-it 整理的 CommonMark 测试（`good.txt` 带 `src line` 描述） |
| `markdown-it/markdown-it/*.txt` | 同上 | markdown-it 扩展边界用例：tables / strikethrough / commonmark_extras / xss / fatal / normalize / proto 等 |
| `markdown-test-1.0/*.text`+`.html` | https://github.com/vmg/redcarpet/tree/master/test/MarkdownTest_1.0.3/Tests （原始 MarkdownTest_1.0） | John Gruber 时代的 Markdown.pl 整篇文档测试集 |

仓库里没有提交下载压缩包；只保留需要的文本文件。`markdown-it/markdown-it/linkify.txt`、`smartquotes.txt`、`typographer.txt` 依赖 markdown-it 自身选项（Note 未启用），在测试里计数为 `skip`（`requiredOption`），不参与通过/失败判定。

## 测什么

主测试文件：`markdown-test.test.tsx`。

1. **块模型语义对比（全量）**
   - `parseMarkdownSource(markdown)` 分片（`markdown-codec.ts`）
   - `convertMarkdownDocumentToBlocks(markdown)` 把 mdast 转成 Note 的 BlockNote 块树（`markdown-blocks.ts`）
   - 经真实 `BlockNoteEditor.create({ schema: noteEditorSchema })` + `BlockNoteMarkdownAdapter.loadMarkdown` 落到 `editor.document`
   - `canonical-blocks.ts` 把块树归一化成与 `canonical-html.ts` 解析期望 HTML 得到同构的语义树（标题级别、强调/删除线/行内代码/链接/图片、列表嵌套与起始序号、task list、表格行列/对齐、代码块语言、blockquote 子块、math、inlineImage、未知块等），逐条比对
   - 期望 HTML 为 `<IGNORE>` 的用例（cmark-gfm 的“不崩溃”回归）只验证加载不抛错
2. **设计上的保护行为**
   - `markdown-codec.ts` 会把含原始 HTML / MDX / footnote 等节点的分片标记为 `protectedReason`，渲染为 `protectedMarkdown` 原文保留块
   - 对这类分片断言“每个受保护分片都对应一个 `protectedMarkdown` 块，且 `reason` 与原文一致”，不要求渲染成 HTML
3. **真实组件 DOM 冒烟**
   - 用 `@testing-library/react` 渲染真实 `NoteEditorView`，断言 h1/strong/em/s/code/a、表格单元格、task list 复选框、代码块语言、KaTeX 行内公式、内联图片（src/alt/title）、HTML 保护块，以及多块 blockquote（`richQuote`）能包住子块

## 已知差异台账（`known-divergences.ts`）

Note 的渲染方言是 **CommonMark + GFM（remark-parse + remark-gfm）**，并且**按设计不渲染原始 HTML**。部分测试语料来自其它方言或实现了其它方言的预期，无法也不需要把渲染器改成它们的方言；这些用例集中登记在 `known-divergences.ts`（带分类与原因），失败时计入 `known=` 而不是 `fail=`：

- `gfm-autolink-extension`：核心模式（未启用扩展）样例期望裸 URL/邮箱保持纯文本；Note 始终启用 remark-gfm 扩展自动链接字面量
- `micromark-limitation`：micromark 的 GFM 自动链接字面量实现尚未覆盖 cmark-gfm 的 `mailto:`/`xmpp:` 前缀等细节（上游 TODO）
- `markdown-it-*`：markdown-it 自身插件/规范化器语义（typographer 弯引号与破折号、strikethrough 单波浪线/多波浪线规则、表格优先级、IDN/punycode/IPv6 URL 规范化等）
- `legacy-markdown-pl`：MarkdownTest_1.0 的 Markdown.pl 时代行为（如 `[link] [1]` 允许空格、硬换行后的 `*` 不成为列表、标题中未转义引号、Tab 代码列等），与 CommonMark/GFM 冲突，Note 按 CommonMark/GFM 渲染才是正确行为
- 其余逐条差异（`markdown-it/commonmark_extras` 的非 BMP 标点强调、图片 alt 换行、嵌套引用标签等）也按用例逐条登记原因

新增失败不能直接加台账：先确认是渲染器 bug 就修，确实属于方言/引擎差异再登记。

## 渲染链路（改动涉及位置）

- `packages/frontend/src/components/NoteViewer/editor/markdown-codec.ts`：分片/受保护判定/原文切片替换
- `packages/frontend/src/components/NoteViewer/editor/markdown-blocks.ts`：mdast → `NotePartialBlock[]` 转换（整篇一次解析，正确解析引用式链接；URL 归一化与安全协议校验；软换行→空格、硬换行→换行、表格行列补齐、代码块 info string 等）
- `packages/frontend/src/components/NoteViewer/editor/note-editor-adapter.ts`：加载/回读源码（引用定义切片无块但保留原文）
- `packages/frontend/src/components/NoteViewer/editor/note-editor-schema.tsx`：自定义块/行内内容（`math`、`inlineMath`、`inlineImage`、`richQuote`、`protectedMarkdown`），`code` 样式放宽 mark 排斥以支持 `<em><code>`/链接内代码
- `packages/frontend/src/components/NoteViewer/editor/note-editor-view.css`：`richQuote` 左侧引用线样式与锚点隐藏
- 本目录 `canonical-*.ts`：期望 HTML 与 BlockNote 块树的规范化比较
