# #14 反馈入口 — 执行计划

> 注：2.2.0 起反馈入口改为打开 GitHub Issues；下文是历史方案，其中邮箱已替换为占位地址。

## 目标

在网页版前端添加反馈入口，点击后触发邮件发送，收件地址为 `feedback@example.com`。

## 方案

反馈入口放在网页版（前端），不单独放在 Electron 模式里。点击后通过 `mailto:` 链接打开用户本地邮件客户端，自动填充收件人和主题。

不需要自建表单或 GitHub Issues——最简单最可靠。

## 执行步骤

### Step 1：添加反馈按钮

在前端 Layout 中添加反馈入口。桌面端放在 LeftSidebar 底部，移动端放在 MoreActionSheet 中。

```typescript
// 反馈按钮组件
const FEEDBACK_EMAIL = "feedback@example.com";
const FEEDBACK_SUBJECT = "KnowledgeWorld 用户反馈";

function FeedbackButton() {
  const handleClick = () => {
    const mailto = `mailto:${FEEDBACK_EMAIL}?subject=${encodeURIComponent(FEEDBACK_SUBJECT)}`;
    window.open(mailto);
  };
  return (
    <button onClick={handleClick} title="反馈">
      📧 反馈
    </button>
  );
}
```

### Step 2：桌面端 — LeftSidebar

在 `packages/frontend/src/components/LeftSidebar/LeftSidebar.tsx` 中，侧边栏底部（设置按钮旁边）添加反馈按钮。

### Step 3：移动端 — MoreActionSheet

在 `packages/frontend/src/components/MobileBottomNav/` 的 MoreActionSheet 中添加反馈选项。

### Step 4：验证

1. 桌面端：LeftSidebar 底部看到反馈按钮 → 点击 → 打开邮件客户端 → 收件人 + 主题已填充 ✅
2. 移动端：MoreActionSheet 中看到反馈选项 → 点击 → 同上 ✅
3. Electron 模式：反馈按钮同样可用（window.open 在 Electron 中也会触发系统邮件客户端）✅

## 改动文件

| 文件 | 改动 |
|---|---|
| `packages/frontend/src/components/LeftSidebar/LeftSidebar.tsx` | 添加反馈按钮 |
| `packages/frontend/src/components/MobileBottomNav/` | MoreActionSheet 添加反馈选项 |

## 不做的事情

- ❌ 不做自建反馈表单（需要后端服务 + 数据库，成本太高）
- ❌ 不做 GitHub Issues 反馈（普通用户没有 GitHub 账号）
- ❌ 不在 Electron 模式单独做反馈入口（两端共用前端组件）
