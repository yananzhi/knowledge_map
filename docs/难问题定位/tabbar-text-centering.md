# TabBar 文字"偏上"问题定位

> **文档状态：✅ 问题已修复**（2026-06 审计）
> 修复方案(boxSizing: "border-box")已在LeftSidebar.tsx中生效，问题持续解决。

## 问题现象

TabBar 中的文字视觉上偏上，没有垂直居中。这个问题被反复修复了多次——调整 padding、lineHeight、alignItems——每次修改后 AI 和自动化测试都报告"通过"，但用户始终反馈"还是偏上"。

最终发现：**问题根本不在 TabBar**。LeftSidebar 的 `height:"100%"` + `paddingBottom:12px` 在默认 `box-sizing:content-box` 下，实际高度比容器多了 12px，导致 Layout 的 `overflow:hidden` 把整个页面向上滚动了 12px（scrollTop=12）。TabBar 本身的居中逻辑是对的，但因为页面整体上移了 12px，看起来文字就是偏上。

## 修复历程

### 第一轮：调整 TabBar 内部样式（失败）

直觉认为问题出在 TabBar 自身的布局，开始调整：

1. **`alignItems: "center"` → `alignItems: "stretch"`**：让 tab div 撑满高度，内部再居中
2. **`borderBottom` → `box-shadow: inset`**：border 参与盒模型影响 flex 居中计算，box-shadow 不参与
3. **显式设置 `lineHeight: "39px"`**：默认 line-height:normal 使字形偏上
4. **`paddingTop: "1px" ~ "3px"`**：补偿 CJK 字体 ascent:descent 不对称

每一项改动后，用 Playwright 的 Range API + getBoundingClientRect 测量字形位置，结果都显示几何居中偏差 < 2px。测试全部通过。但用户仍说偏上。

### 第二轮：怀疑 Playwright 测量不准（未果）

怀疑 headless Chromium 的字体和用户实际浏览器不同：
- 字体是 `system-ui`，不同 OS 渲染不同
- 添加了 `fontFamily: "system-ui, -apple-system, sans-serif"` 明确指定

测量结果始终显示居中，用户反馈始终偏上。

### 第三轮：用户提供了关键线索

用户说："页面刚显示的时候是居中的，但是显示全了以后，整个页面又向上调了一下。所有页面的都向上移了一些，包括下面的配置按键。"

这句话改变了排查方向——**不是 TabBar 的问题，是整个页面在偏移**。

### 第四轮：定位根因

用 Playwright 的 `evaluate` 检查 Layout 容器的 scroll 状态：

```javascript
const layout = root?.firstElementChild;
layout.scrollHeight;  // 732
layout.clientHeight;  // 720
layout.scrollTop;     // 12  ← 页面被向上滚了 12px
```

然后检查 Layout 各子元素的高度：

```javascript
// LeftSidebar (index 0)
actualHeight: 732   // 比容器多 12px！
paddingBottom: "12px"
boxSizing: "content-box"  // ← 根因
```

`height: "100%"` 在 `content-box` 模式下，padding 不计入 height，所以实际渲染高度 = 720px + 12px = 732px，超出了 Layout 容器。Layout 设了 `overflow: hidden`，浏览器自动产生 scrollTop=12 把内容向上推。

**修复**：LeftSidebar 加 `boxSizing: "border-box"`，一行代码解决。

## 为什么 AI 和测试都发现不了这个问题

### AI 的盲区

1. **局部推理陷阱**：用户说"TabBar 文字偏上"，AI 自然聚焦在 TabBar 组件内部。每次修改 TabBar 后测量确认居中，就认为问题解决了。但测量是在**已经偏移的页面**上做的——测量结果相对于 TabBar 是对的，相对于整个视口是错的。

2. **缺乏全局视角**：AI 逐文件修改，没有从整体布局链路（html → body → #root → Layout → LeftSidebar + Main + ChatPanel）去排查。人类的"所有东西都偏了"比 AI 更容易触发全局排查。

3. **测试通过 = 误判问题已解决**：Playwright 测试测量的是 TabBar 内部字形相对于 TabBar 容器的偏移量，不是相对于浏览器视口的偏移量。当整个页面上移 12px 时，TabBar 内部的相对居中仍然是完美的。

### Playwright 测试的盲区

测试代码（简化版）：

```typescript
const barRect = bar.getBoundingClientRect();
const glyphRect = range.getBoundingClientRect();
const glyphTop = glyphRect.y - barRect.y;
const glyphBottom = (barRect.y + barRect.height) - (glyphRect.y + glyphRect.height);
expect(Math.abs(glyphTop - glyphBottom)).toBeLessThan(2);
```

这个测试回答的问题是：**字形在 TabBar 内部是否居中？** 答案：是的，完美居中（偏差 0px）。

但它没有回答的问题是：**TabBar 本身在页面上的位置是否正确？** 答案：不是，整个页面上移了 12px。

`getBoundingClientRect()` 返回的是相对于视口的坐标。当 Layout 的 scrollTop=12 时，所有元素的 rect.y 都减少了 12px。但测试做的是相对计算（glyphTop - barTop），scrollTop 的影响被抵消了。

### 要测到这个 bug，测试需要检查

```typescript
// 检查 Layout 容器没有被异常滚动
const layout = document.getElementById('root')?.firstElementChild;
expect(layout.scrollTop).toBe(0);

// 或者检查 TabBar 的绝对位置
const tabBar = document.querySelector('[data-testid="tab-bar"]');
const tabBarRect = tabBar.getBoundingClientRect();
expect(tabBarRect.y).toBe(0);  // TabBar 应该紧贴视口顶部
```

## 教训

1. **局部测试通过不能证明全局正确**：组件内部的相对测量可能完美，但组件在页面中的绝对位置可能错误。自动化测试需要同时覆盖"组件内部正确性"和"组件在页面中的位置正确性"。

2. **"所有东西都偏了"是全局布局问题的信号**：当用户反馈多个区域都有相同的偏移时，应该优先排查全局布局（容器 scroll、margin、box-sizing），而不是逐个调整子组件。

3. **scrollTop 是隐形杀手**：`overflow: hidden` 不显示滚动条，用户和 AI 都不容易意识到页面被滚动了。检查容器 scrollTop 是排查"整体偏移"类问题的第一步。

4. **box-sizing 默认值的坑**：CSS 默认 `content-box`，padding 不计入 height/width。在 flex 布局中，子元素的 padding 会导致实际尺寸超出声明的 `height: 100%`，撑高父容器产生滚动。显式设置 `box-sizing: border-box` 应该作为最佳实践。
