# Bug: Electron 模式下"返回知识地图"按钮无效

## 状态：已修复（待验证）

## Context

知识节点 HTML 页面中的"返回知识地图"按钮（`<button class="back-btn" onclick="goBack()">← 返回知识地图</button>`）在浏览器模式下正常工作，但在 Electron 模式下点击无反应。

## 根因分析

### 诊断过程

1. **初步猜测**：PageViewer 的 origin 校验拦截了消息 → 修复了白名单 → **没解决**
2. **第二次猜测**：targetOrigin 从 `window.location.origin` 改为 `"*"` → 修复了 tools.ts 和 seed HTML → **没解决**
3. **第三次猜测**：sandbox 的 `allow-same-origin` 导致冲突 → 去掉 `allow-same-origin` → **没解决**
4. **注入诊断脚本**：逐步测试 `window.parent.postMessage` 的每一步 → **找到根因**

### 真正的根因

**三层问题叠加：**

1. **PageViewer origin 校验**：`navigate_back` 等消息被 origin 校验拦截（已修复：加入跨 origin 白名单）

2. **postMessage 的 targetOrigin 是无效的 `"null"` 字符串**：
   - srcdoc iframe 中 `window.location.origin` 返回字符串 `"null"`（不是 null 值）
   - `"null"` 不是有效的 URL origin，浏览器抛 **SyntaxError**（不是 SecurityError）
   - 错误信息：`SyntaxError: Failed to execute 'postMessage' on 'Window': Invalid target origin 'null' in a call to 'postMessage'.`
   - 用 `"*"` 作为 targetOrigin → 成功

3. **运行时数据不随编译更新**：
   - seed HTML 和 tools.ts 模板已改为 `"*"`
   - 但打包 exe 中的运行时数据（`data/{userId}/nodes/`）仍是旧版 `window.location.origin`
   - 重新打包不会覆盖已存在的运行时数据
   - 所以即使模板已修复，旧页面仍然失败

### 诊断数据

| 测试项 | 结果 |
|---|---|
| srcdoc iframe origin | `"null"` (opaque origin) |
| `postMessage(data, "*")` | ✅ 成功 |
| `postMessage(data, "null")` | ❌ SyntaxError: Invalid target origin 'null' |
| `postMessage(data, "")` | ❌ SyntaxError: Invalid target origin '' |
| 打包 exe 中 postToHost 源码 | `window.parent.postMessage({...}, window.location.origin)` ← 旧版本 |

## 修复方案

### 1. PageViewer.tsx — 跨 origin 白名单（已实施）

将 `navigate_back`、`submit_answers`、`evaluate_answers` 加入跨 origin 白名单。

### 2. HTML 模板 — targetOrigin 改 `"*"`（已实施）

tools.ts、seed HTML、test fixtures 中的 `postToHost` 的 targetOrigin 改为 `"*"`。

### 3. PageViewer.tsx — `fixPostMessageTargetOrigin()` 兜底修复（已实施）

在 desktop 模式下，注入 srcdoc 前自动替换 HTML 中的 `window.location.origin` 为 `"*"`：

```typescript
function fixPostMessageTargetOrigin(html: string): string {
  return html.replace(
    /,\s*window\.location\.origin\s*\)/g,
    ', "*")'
  );
}
```

这确保即使运行时数据中的 HTML 是旧版本，postMessage 也能正常工作。

### 4. sandbox 属性调整（已实施）

desktop 模式下使用 `sandbox="allow-scripts allow-popups"`（不含 `allow-same-origin`），避免 `file://` origin 冲突。

## 待验证

- [ ] 重新 `build_exe.bat` 打包后，在 Electron 中测试"返回知识地图"按钮
- [ ] 测试"提交答案"和"评估答案"功能
- [ ] 验证 server 模式不受影响
