# 根除动画中 LaTeX 未渲染问题 — MutationObserver 自动检测 + renderMath 延迟执行

## Context

动画中 LaTeX 公式概率性显示为原始文本（如 `$\frac{1}{2}$`），而非渲染后的数学公式。现有缓解措施（LLM prompt 指令、edit_html 提示、Playwright 检测）都是源码级/事后检查，无法在运行时保证 LaTeX 被渲染。

**两个根因**：
1. **LLM 忘记调用 `renderMath()`**：动画 IIFE 动态修改 DOM 后不调用 `renderMath()`，KaTeX 只在页面加载时自动渲染一次
2. **`renderMath()` 时序问题**：即使 LLM 调用了 `renderMath()`，由于 KaTeX 是 `defer` 加载，IIFE 内联脚本在 KaTeX 加载前执行，`renderMath()` 检查 `typeof renderMathInElement === 'function'` 为 false，静默返回 — 调用无效

**解决方案**：在 HTML 模板中注入 **MutationObserver + renderMath 延迟队列**，运行时自动检测新 DOM 内容并触发 LaTeX 重渲染，彻底消除对 LLM 合作的依赖。

## 改动清单

### 1. 增强 `renderMath()` — 延迟执行队列

当前 `renderMath()` 在 KaTeX 未加载时静默失败。改为：
- 当 KaTeX 未就绪时，将 target 入队 `__katexQueue`
- KaTeX `onload` 时调用 `__onKatexReady()` 刷队列
- KaTeX 就绪后走即时路径

### 2. 添加 MutationObserver — 自动检测 DOM 变更

在 `<script>` 块中新增：
- `__scheduleMathRender()`：RAF 去抖，一帧最多触发一次 `renderMath(document.body)`
- `__initMathObserver()`：创建 MutationObserver，观察 `document.body` 的 `childList + subtree + characterData`
- **防无限循环**：过滤 KaTeX 自身产生的 DOM 变更（`.katex`、`.katex-display`、`.katex-mathml` 类名 + `closest('.katex')` 检查）
- **初始化时机**：`document.body` 存在时立即初始化，否则等 `DOMContentLoaded`

### 3. 修改 KaTeX auto-render 的 `onload` 处理器

在 `onload` 末尾加 `__onKatexReady()`：
```
onload="renderMathInElement(document.body, {...}); __onKatexReady();"
```

### 4. 更新 LLM prompt（告知自动渲染，降低认知负担）

- `context.ts` 数学公式规则：改为"页面会自动重新渲染 LaTeX，无需手动调用 renderMath()"
- `GENERATE_VIZ_PROMPT_PREFIX`：类似更新
- `VIZ_COMPOSITION_RULES` 模板片段：同步更新

### 5. 测试更新

- `html-utils.test.ts`：新增断言 `buildHtmlDocument()` / `buildVizHtmlDocument()` 输出包含 `MutationObserver`、`__onKatexReady`
- `65-animation-latex-rendering.test.ts`：新增断言输出包含 `MutationObserver`；原有 `renderMath` 断言保留（手动调用仍有效）

## 关键文件

| 文件 | 改动 |
|---|---|
| `packages/backend/src/agents/tools.ts` | `buildHtmlDocument()` 行 257-267（renderMath 替换）、行 52（onload 改）；`buildVizHtmlDocument()` 行 510-522（renderMath 替换）、行 504（onload 改）；`VIZ_COMPOSITION_RULES` 行 713-749（模板片段同步）；`GENERATE_VIZ_PROMPT_PREFIX` 行 708 |
| `packages/backend/src/agents/context.ts` | 行 382-387 数学公式规则更新 |
| `packages/backend/src/agents/html-utils.test.ts` | 新增 MutationObserver 存在性断言 |
| `packages/backend/src/test-cases/65-animation-latex-rendering/65-animation-latex-rendering.test.ts` | 新增 MutationObserver 断言 |

## 新增代码核心逻辑（ES5 风格，嵌入 HTML 模板）

```js
var __katexReady = false;
var __katexQueue = [];
var __mathObserverRAF = null;

function renderMath(container) {
  var target = container || document.body;
  if (__katexReady && typeof renderMathInElement === 'function') {
    renderMathInElement(target, {
      delimiters: [
        {left: '$$', right: '$$', display: true},
        {left: '$', right: '$', display: false}
      ]
    });
  } else {
    __katexQueue.push(target);
  }
}

function __onKatexReady() {
  __katexReady = true;
  while (__katexQueue.length > 0) {
    var target = __katexQueue.shift();
    if (typeof renderMathInElement === 'function') {
      renderMathInElement(target, {
        delimiters: [
          {left: '$$', right: '$$', display: true},
          {left: '$', right: '$', display: false}
        ]
      });
    }
  }
}

function __scheduleMathRender() {
  if (__mathObserverRAF !== null) return;
  __mathObserverRAF = requestAnimationFrame(function() {
    __mathObserverRAF = null;
    renderMath(document.body);
  });
}

function __initMathObserver() {
  if (typeof MutationObserver === 'undefined') return;
  var observer = new MutationObserver(function(mutations) {
    for (var i = 0; i < mutations.length; i++) {
      var m = mutations[i];
      var target = m.target;
      // 过滤 KaTeX 自身 DOM 变更，防无限循环
      if (target.nodeType === Node.ELEMENT_NODE) {
        if (target.classList && (
          target.classList.contains('katex') ||
          target.classList.contains('katex-display') ||
          target.classList.contains('katex-mathml')
        )) continue;
        if (target.closest && target.closest('.katex')) continue;
      }
      if (target.nodeType === Node.TEXT_NODE && target.parentElement) {
        if (target.parentElement.closest && target.parentElement.closest('.katex')) continue;
      }
      var skip = false;
      if (m.addedNodes) {
        for (var j = 0; j < m.addedNodes.length; j++) {
          var node = m.addedNodes[j];
          if (node.nodeType === Node.ELEMENT_NODE) {
            if (node.classList && (
              node.classList.contains('katex') ||
              node.classList.contains('katex-display') ||
              node.classList.contains('katex-mathml')
            )) { skip = true; break; }
            if (node.querySelector && node.querySelector('.katex')) { skip = true; break; }
            if (node.closest && node.closest('.katex')) { skip = true; break; }
          }
        }
      }
      if (skip) continue;
      __scheduleMathRender();
      return;
    }
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true
  });
}

// 初始化：body 存在时立即开始，否则等 DOMContentLoaded
if (document.body) {
  __initMathObserver();
} else {
  document.addEventListener('DOMContentLoaded', __initMathObserver);
}
```

## 验证步骤

1. `npm run build` — 全量编译
2. `cd packages/backend && npm test` — 现有测试通过 + 新断言通过
3. 手动检查：用生成的动画 HTML 页面在浏览器中加载，确认：
   - 静态 LaTeX 自动渲染 ✓
   - 动画 IIFE 不调用 renderMath() 时，公式仍自动渲染 ✓
   - 用户交互（按钮点击等）触发的动态 LaTeX 也自动渲染 ✓
   - 无无限循环（浏览器控制台无报错） ✓
4. `cd packages/backend && npm run test:all` — 全量测试
