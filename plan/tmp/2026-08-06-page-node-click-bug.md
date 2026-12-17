# 修复：页面节点换行后点击小图标打不开页面

## Context（为什么改）

用户反馈：知识图谱里页面类型的节点，点击右上角 📄 小图标偶尔打不开页面；**当节点 label 换行（多行）时，概率极大**。用户最初怀疑是 `has_html` 判断有问题，但经诊断判断逻辑正确，真正根因是 d3 update 块的 DOM 层级 bug。

## 根因（已定位，非猜测）

文件：`packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx`

节点 `<g>` 内 SVG 子元素的 DOM 顺序决定 z-order（后 append 的在上层）。

**enter 块（875-915）** append 顺序：
`rect → check → label(多行 text) → page-indicator-hit(透明圆) → page-indicator(📄图标)`
→ hit 圆在最上层，点击能命中。✓ 正常。

**update 块（1058-1147 `nodeMerge.each`）** 当 label 变化（换行/编辑/刷新）触发 d3 update 时：
- 1076 行 `sel.selectAll(".node-label").remove()` 删掉旧 label
- 1079 行 `sel.append("text")` 重新 append label —— **append 加到 `<g>` 末尾**
- 此时 `<g>` 顺序变成：`rect → check → hit圆 → 图标 → 新label`
- **新 label 跑到了 hit 圆上层**

label 的 `pointer-events: auto`（1087 行）。多行 label 第一行 y = `-height/2 + PAD_Y`，节点越高这行越往上，**覆盖到 hit 圆所在的右上角区域**（hit 圆固定在 `cx=0.4em, cy=-0.8em`）。

于是点击 hit 圆位置时，实际命中的是上层 label text → 触发 label click（1089 行，只选中节点）→ `stopPropagation`（1091）→ hit 圆 click 不执行 → **打不开页面**。

- 单行 label：文字偏中下，不易盖到右上角 hit 圆 → 偶发
- 多行换行 label：第一行上移盖住 hit 圆 → 高概率

**完全吻合用户观察到的"换行更容易出现"。**

`has_html` 判断（877 行）本身正确，无需改。

## 改动清单

### 1. 修复（核心一行 + 顺带定位）
`KnowledgeMap.tsx` update 块（1147 行 `nodeMerge.each` 结束前）：
- `sel.select(".page-indicator-hit").raise()` —— 把 hit 圆重新提到 `<g>` 末尾（最上层），恢复 enter 时的层级关系
- `sel.select(".page-indicator").raise()` —— 图标同理提到 hit 圆下方、label 上方
- （可选）顺带按新 width/height 重新定位 hit 圆和图标的 cx/cy，让它们随节点尺寸适配而非固定 em，进一步降低换行错位

### 2. TDD 失败测试
`KnowledgeMap.test.tsx` 新增测试：
- 渲染含 `has_html: true` 且 label 为长文本（>10 字符触发换行）的页面节点
- 触发 update（mapVersion 0→1，mock 第二次返回换行 label 数据）
- update 后点击 `.page-indicator-hit`
- 断言 `onNodePageOpen` 被调用（修复前失败：label 盖住 hit 圆，点击只触发选中；修复后通过）

测试用 BUG: 前缀标记，修复后去掉前缀。

## 关键文件
- `packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx`（enter 875-915、update 1058-1147）
- `packages/frontend/src/components/KnowledgeMap/KnowledgeMap.test.tsx`（复用 996 行现成 hit 圆点击测试模式）
- `packages/frontend/src/components/KnowledgeMap/measure.ts`（MAX_CHARS_PER_LINE=10，>10 字符换行）

## 验证步骤
1. 先写失败测试，跑 `npm test`（frontend）确认复现失败
2. 加 `.raise()` 修复
3. 跑 frontend 测试确认通过
4. 跑 `node scripts/test.mjs smoke` 全绿
5. （可选）启动 app 手动验证换行节点点击

## 关于测试形式
不需要 Playwright。根因在 SVG DOM 层级，jsdom 有真实 DOM 顺序，组件测试能复现。现有 KnowledgeMap.test.tsx 基建齐全（d3 + fireEvent + SVG mock）。
