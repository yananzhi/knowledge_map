# 换行节点点不开页面：D3 update 重建 label 打乱 SVG z-order

> **文档状态：✅ 已修复**（2026-08-06）
> 关联代码：[KnowledgeMap.tsx](../../packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx)（enter 块 875-915、update 块 1058-1147）
> 关联测试：[KnowledgeMap.test.tsx](../../packages/frontend/src/components/KnowledgeMap/KnowledgeMap.test.tsx)（`📄 hit circle stays above wrapped label + fresh data after d3 update`）

## 问题现象

知识图谱里页面类型的节点（带 📄 小图标的），点击右上角小图标打开页面，**偶发打不开**。用户的关键观察：

> 「当整个节点上的 Label 出现换行时，好像点击那个页面都打不开。这是偶发问题，但概率很大。」

单行 label 的节点基本能正常打开；**一旦 label 换行成双行/多行，打不开的概率急剧上升**。

用户最初怀疑是 `has_html` 判断有问题。

## 根因总览

**不是判断逻辑错。** `has_html` 判断本身正确。真正根因是 **D3 update 分支重建 label 时打乱了 SVG 的 DOM 层级（z-order），导致换行后的文字盖住了打开页面用的透明命中圆**。

```
节点 <g> 子元素顺序 = SVG 图层顺序（后 append 的画在上层）

首次渲染 (enter)：rect → check → label → hit圆 → 图标
                                        ↑ hit 圆在 label 上层，点击能命中 ✓

label 变化触发 update：
  sel.selectAll(".node-label").remove()   删旧 label
  sel.append("text")...                   append 新 label → 加到 <g> 末尾！

更新后顺序：rect → check → hit圆 → 图标 → label(被挪到最顶)
                                        ↑ label 盖到 hit 圆上层
                                          双行 label 第一行上移到右上角 → 盖住 hit 圆
                                          点击命中 label（只选中）而非 hit 圆（打开页面）→ 打不开 ✗
```

换行是高发条件而非根因：换行让节点变高，第一行文字 y 坐标上移到右上角 hit 圆所在区域，几乎 100% 盖住；单行文字偏中下，盖不到，所以偶发。

---

## 定位过程

### 第一步：误判——以为是"命中区域太小"

最初读代码看到打开页面的唯一入口是 `.page-indicator-hit` 透明圆（半径 12px，固定在节点右上角 `cx=0.4em, cy=-0.8em`），而节点本体点击只做选中。于是**误判根因**是"命中目标太小且偏，用户点的是文字/节点中心，点不到那个 12px 小圆"。

这个判断方向错了。**用户纠正**：

> 「你看到的现象跟我描述的不一样。我知道需要点击那个小页面才能打开，但当 Label 出现换行时，好像点击那个页面都打不开。」

——意思是：**即使去点那个小图标本身，换行时也偶发打不开**。这是"点中了却没触发"，不是"点歪了"。这个纠正把定位方向从"命中区域设计"转向"点中了为什么 handler 不执行"。

> 教训：bug 诊断时**现象描述的精确性决定方向**。"点不中"（没点到）和"点中了打不开"（点到了但没触发）是两个完全不同的根因方向。用户的纠正一步把排查从 UI 布局层拉回到 DOM 事件层。

### 第二步：从 DOM 层级找"点中了却没触发"

重新读 enter 块（875-915）和 update 块（1058-1147）的 append 顺序：

- **enter** append 顺序：`rect(810) → check(818) → label(836) → page-indicator-hit(881) → page-indicator(903)`。hit 圆在 label **之后**，画在 label 上层。✓
- **update** 块（1076）重建 label：`sel.selectAll(".node-label").remove()` 然后 `sel.append("text")`。`append` 把新 label 加到 `<g>` **末尾**——此时末尾已经是 `page-indicator-hit` 和 `page-indicator` 之后了。

**结论：update 后 label 被挪到了 hit 圆上层。** label 的 `pointer-events: auto`（844/1087 行），会响应点击。

### 第三步：验证"为什么单行偶发、双行高发"

label 第一行 y 坐标 = `-height/2 + PAD_Y`（measure.ts：节点越高，第一行越往上）。

- 单行：节点矮，文字偏中下，离右上角 hit 圆远 → 盖不到 → 偶发
- 双行/多行：节点变高，第一行上移到节点顶部附近 → **盖住右上角 hit 圆区域** → 几乎 100% 命中 label 而非 hit 圆

完全吻合"换行时概率极大"。

### 第四步：写测试时发现 jsdom 复现不了几何覆盖

按 TDD 先写失败测试：渲染换行节点 → update → 点 hit 圆 → 断言 `onNodePageOpen` 被调用。

测试确实失败了，但失败原因不对——`onNodePageOpen` **被调用了**，只是传的 label 是旧值。这暴露了**另一个问题**，但没复现"打不开"。

根因：**jsdom 的 `fireEvent.click(el)` 直接把事件派发到目标元素，不做几何命中检测，也不管 `pointer-events` / z-order**。所以不管 label 有没有盖住 hit 圆，`fireEvent.click(hitCircle)` 都会触发 hit 圆的 handler。几何覆盖在 jsdom 里复现不了。

> 教训：jsdom 不做 hit-testing。涉及"上层元素遮挡下层元素点击"的 bug，不能用"点击行为"在 jsdom 复现，要改测**结构性根因**（DOM 层级顺序）。

### 第五步：改测结构性根因 + 顺带挖出数据陈旧

写临时调试测试，打印 update 后 `<g>` 子元素顺序和 hit 圆绑定的数据：

```
AFTER update children order: [rect, check, hit圆(idx=4), 图标, label×3(... idx=9)]
hitIdx=4 lastLabelIdx=9 hitAfterLabel=false   ← hit 圆在 label 之前（被盖在下层）
AFTER hit __data__.label: "函数"               ← 旧 label！update 后 hit 圆数据没更新
```

两点确认：
1. **z-order 错乱**：hit 圆 index 4，label index 9，hit 圆在 label 下层。
2. **数据陈旧**：hit 圆的 `__data__` 是旧 label。因为 hit 圆的 click handler 闭包捕获了 enter 时的 `d`（875 行 `nodeEnter.each(function(d){...})`），update 不重建 hit 圆，handler 永远用旧 `d`。

把测试改成断言**结构性根因**（update 后 hit 圆在 DOM 中应位于所有 label 之后）+ 数据新鲜度（hit 圆绑定数据应是新 label），稳定复现，修复后通过。

---

## 修复

在 [KnowledgeMap.tsx](../../packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx) 的 update 块（`nodeMerge.each`）末尾，对页面节点（`has_html || node_type === "page:wrongbook"`）加：

```ts
if (d.data.has_html || d.data.node_type === "page:wrongbook") {
  sel.select(".page-indicator-hit")
    .on("click", function (event) {
      event.stopPropagation();
      if (editModeRef.current) return;
      if (onNodeSelectRef.current && selectedNodeIdRef.current !== d.data.id) {
        onNodeSelectRef.current(d.data.id);
      }
      if (onNodePageOpenRef.current && (!readOnlyRef.current || previewCommitHashRef.current)) {
        onNodePageOpenRef.current(d.data.id, d.data.html_file ?? "", d.data.label, d.data.node_type);
      }
    })
    .raise();                              // ① 修 z-order：hit 圆提到 <g> 末尾，回到 label 上层
  sel.select(".page-indicator").raise();   //    图标同理提到 label 上层
}
```

两件事：

1. **`.raise()`**（核心）：d3 的 `raise()` 把元素移到父节点末尾。update 重建 label 后，hit 圆和图标被 raise 到末尾，恢复 enter 时"hit 圆在 label 之上"的正确层级。换行 label 再也盖不住 hit 圆，点击能命中。
2. **重新 `.on("click", ...)`**：用 update 块的最新 `d`（update 的 `nodeMerge.each(function(d){...})` 里 `d` 是新数据）重新绑 handler，覆盖 enter 时的旧闭包。修数据陈旧——否则修了 z-order 后点中 hit 圆会传旧 label 给打开页面函数。

**没动的东西**：`has_html` 判断逻辑、enter 块、hit 圆位置（保持 em 单位，避免视觉跳动）、选中/编辑语义。最小改动，30 行。

### 为什么不在 update 块重新定位 hit 圆位置

诊断时考虑过把 hit 圆从固定 `cx=0.4em, cy=-0.8em` 改成按节点尺寸 `cx=width/2-10, cy=-height/2+10`（让图标随换行自适应位置）。**放弃了**——位置重定位有视觉风险（em→px 换算不准会跳动，且要和 enter 块一致避免首帧闪），而 `.raise()` 已经解决了"点不中"。位置问题不是 bug 根因（图标在右上角本身是设计意图），不动它。

---

## 验证

- **TDD**：新测试修复前失败（`expected 4 to be greater than 9`，hit 圆 index 4 < label index 9，复现 z-order 错乱），修复后通过。
- **回归**：KnowledgeMap 全套 223 测试通过。
- **smoke**：shared + backend + frontend + electron + audit 全绿。
- **手动验证**：用户在真实 app 验证换行节点点击 📄 图标能打开页面，确认修复。

---

## 模式总结：D3 update 重建子元素会打乱 SVG z-order

这是个**可复发的模式**，不止 hit 圆：

> 在 D3 的 update 分支里，凡是用 `selection.selectAll(".xxx").remove()` + `selection.append(...)` 重建某类子元素，都会把重建的元素挪到父节点末尾（最上层）。如果父节点里还有其它需要保持在上层的元素（命中区、图标、指示器），它们的图层关系就会被破坏。

本例中 `node-label` 被重建后挪到末尾，盖住了本应在顶层的 `page-indicator-hit`。同样的模式可能潜伏在任何"update 重建 + 依赖 z-order 的命中区/遮罩"组合里。

**排查信号**：
- 现象是"偶发打不开/点不中"，且与节点尺寸/内容变化相关
- 该元素在 enter 块 append、在 update 块用 remove+append 重建
- 涉及 `pointer-events` 和点击命中

**修复模式**：update 块末尾对需要保持上层的元素调 `.raise()`。

**测试要点**：jsdom 不做几何 hit-testing，点击行为测不了图层覆盖；断言 DOM 子元素顺序（结构根因）才稳定。
