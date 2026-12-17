# Debug 页面无法滚动 — 修复设计

## Context（为什么改）

`/debug` 调试仪表盘（设置界面三击「关于」打开）内容一多就无法滚动：

- `index.css:1` 全局 `html, body, #root { height: 100%; overflow: hidden; }`
- DebugPage 是独立于主 Layout 的 standalone 页面，直接渲染进 `#root`
- `Shell` 只有 `minHeight: 100vh`，没有自己的滚动容器
- 内容超出视口后被 `#root` 的 `overflow: hidden` 裁掉，且文档本身（body）不可滚动
- 主应用能滚动是因为各模块内部自带可滚动容器；DebugPage 缺这个

## 正交维度

| 维度 | 取值 | 说明 |
|---|---|---|
| 容器高度 | `height: 100vh`（有界） vs `minHeight: 100vh`（无界） | 无界则 `#root` overflow:hidden 裁掉，无内部滚动 |
| 垂直溢出策略 | `overflowY: auto` vs 无（默认 visible 被裁） | 无 auto/scroll 则内容溢出被裁 |
| 内容量 | 少（不超视口） vs 多（超视口，滚动条出现） | 少内容时不应出现多余滚动条 |
| token 有无 | 有 token（渲染完整面板） vs 无 token（渲染提示） | 无 token 分支同样应可滚动（内容短） |

## 用例选择（维度覆盖）

1. **有界高度 + auto 溢出**：assert Shell 根节点 style 有 `height: 100vh` 且 `overflowY: auto`（本 bug 的直接回归守卫）。
2. **提示分支也可滚动**：无 token 时同样渲染在可滚动容器内（同一 Shell 复用，属同一代码路径，用轻量断言覆盖）。

高维高风险点（state/时序/异常）：本任务为纯渲染样式修复，无状态机/并发/异常分支；维度 3/4 落入同一 Shell 代码路径，第 1 用例已覆盖。

## 改动清单

- `packages/frontend/src/pages/DebugPage.tsx` → `Shell` 的 style 由
  `minHeight: "100vh"` 改为 `height: "100vh", overflowY: "auto"`。
- 新增 `packages/frontend/src/pages/DebugPage.test.tsx`（复现 + 回归）。

## 验证

- `node scripts/test.mjs frontend`（含新测试）全绿
- 手动：打开 `/debug?token=...`，会话批次多时页面可垂直滚动