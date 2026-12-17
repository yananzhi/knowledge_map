# 隐私政策 / EULA 美化显示

## Context

当前隐私政策和最终用户许可协议（EULA）以纯文本 + `whiteSpace: "pre-wrap"` 方式显示，没有任何格式化，看起来很单调。项目已有 `react-markdown` + `remark-gfm` 依赖，以及 `.chat-markdown` CSS 样式类，可以直接复用来渲染 Markdown 格式的内容。

## 方案

将纯文本内容改为 Markdown 格式，使用 ReactMarkdown 渲染，复用现有 `.chat-markdown` 样式类（稍作调整以适配政策文档的阅读场景）。

### 改动清单

1. **`packages/frontend/src/components/PrivacyPolicy/PrivacyPolicy.tsx`**
   - 将 `EULA_TEXT` 和 `PRIVACY_POLICY_TEXT` 从纯文本改为 Markdown 格式
   - 引入 `ReactMarkdown` + `remarkGfm`
   - 内容区域用 `<ReactMarkdown>` 替代纯文本渲染
   - 添加 `.policy-markdown` CSS 类
   - 移除 `whiteSpace: "pre-wrap"` 样式

2. **`packages/frontend/src/index.css`**
   - 新增 `.policy-markdown` 样式块（基于 `.chat-markdown` 调整，增大字号和行距）

## 验证

1. `npm run build` 全量编译通过
2. 桌面端 + 移动端：设置 → 法律与隐私 → 隐私政策 / EULA，确认 Markdown 渲染正常
