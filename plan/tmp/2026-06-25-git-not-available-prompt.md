# 计划：Git 不可用时的检测与用户提示

## Context

历史管理功能依赖系统安装的 Git。当前没有任何 Git 可用性检查——如果系统没有 Git，所有历史操作返回 500 错误，auto-commit（对话/编辑/导入前的自动快照）也会失败，导致核心功能不可用。

**目标**：
1. 用户点击「历史管理」时，如果 Git 未安装，显示友好提示（含平台对应的下载链接）
2. auto-commit 在 Git 不可用时静默跳过，核心功能（对话/编辑/导入）正常运行
3. 统一提示，不区分 server/desktop 模式

## 检查频次策略

**应用启动时检查一次，结果缓存在内存，整个生命周期内不再重复检查。**

理由：
- Git 可用性在应用运行期间几乎不会变——安装 Git 后需要**重启应用**才能生效（PATH 在进程启动时确定）
- 后端：`GitStateService._gitAvailable` 缓存字段，`isGitAvailable()` 首次调用后缓存
- 前端：应用启动时调用 `apiCheckGitStatus()`，结果存入顶层 state，HistoryPanel 直接读取，不自行请求

## 改动清单

### 1. Backend: GitStateService 增加 Git 可用性检测

**文件**: `packages/backend/src/services/git-state-service.ts`

- 新增 `private _gitAvailable: boolean | null = null` 缓存字段
- 新增 `isGitAvailable(): Promise<boolean>` 方法——调用 `simpleGit().version()` 检查 `installed` 字段，结果缓存
- 新增 `autoCommitIfAvailable(userId, message): Promise<GitCommitInfo | null>` 方法——先检查 Git 可用性，不可用时返回 `null`，可用时执行 `ensureRepo` + `autoCommit`

### 2. Backend: 新增 `GET /api/git-status` 端点

**文件**: `packages/backend/src/routes/history-routes.ts`

- 新增 `GET /api/git-status` → `{ gitAvailable: boolean }`
- 轻量级端点，结果缓存后几乎零开销

### 3. Backend: 历史端点增加 Git 不可用时的 503 错误

**文件**: `packages/backend/src/routes/history-routes.ts`

- 4 个现有端点（commits、revert-to、preview、file）在 `ensureRepo()` 前检查 `isGitAvailable()`
- 不可用时返回 `503 { error: "Git is not installed", code: "GIT_NOT_INSTALLED" }`

### 4. Backend: auto-commit 调用点优雅降级

**文件**:
- `packages/backend/src/routes/map.ts` — batch-delete、move、clone 的 pre/post commit
- `packages/backend/src/routes/chat.ts` — delete-session、update-title、pre-prompt、post-prompt 的 commit
- `packages/backend/src/routes/share.ts` — import 的 pre/post commit

**改动模式**:
```typescript
// Before:
await gitStateService.ensureRepo(userId);
const preCommit = await gitStateService.autoCommit(userId, `pre-...`);

// After:
const preCommit = await gitStateService.autoCommitIfAvailable(userId, `pre-...`);
```

响应中 `commit_hash` 已有 `string | null` 类型，`autoCommitIfAvailable` 返回 `null` 时自然适配。

### 5. Frontend: 平台检测工具

**新文件**: `packages/frontend/src/utils/platform.ts`

```typescript
type Platform = "windows" | "mac" | "linux" | "unknown";
function detectPlatform(): Platform       // navigator.platform + UA
function getGitDownloadUrl(p): string     // git-scm.com 平台页
function getGitInstallInstructions(p): string  // 中文安装说明
```

### 6. Frontend: API 函数

**文件**: `packages/frontend/src/services/api.ts`

- 新增 `apiCheckGitStatus(): Promise<{ gitAvailable: boolean }>`
- 新增 IPC channel `git:status`

### 7. Frontend: 启动时 Git 检测 + HistoryPanel 不可用 UI

**文件**: `packages/frontend/src/components/Layout/Layout.tsx`

- 应用启动时（Layout 挂载）调用 `apiCheckGitStatus()`，结果存为顶层 state `gitAvailable: boolean | null`
- 将 `gitAvailable` 作为 prop 传入 `HistoryPanel`

**文件**: `packages/frontend/src/components/HistoryPanel/HistoryPanel.tsx`

- 新增 prop `gitAvailable: boolean | null`
- `loadCommits` 中如果 `gitAvailable === false`，直接跳过加载
- Body 区域：`gitAvailable === false` 时渲染 `GitNotInstalledMessage` 组件替代 commit 列表
- Footer 提示在 Git 不可用时隐藏

**GitNotInstalledMessage UI 设计**:
- 圆形橙色背景图标（Git branch SVG）
- 标题：「历史管理功能需要 Git」
- 说明文字：「版本历史和自动保存功能依赖 Git。请安装 Git 后重启应用，即可使用历史管理。」
- 灰色代码块：平台对应安装说明（macOS: xcode-select / brew；Linux: apt/dnf/pacman；Windows: 下载安装程序）
- 蓝色下载按钮 → `target="_blank"` 跳转 git-scm.com 对应平台页
- 移动端/桌面端自适应（`useIsMobile()`）

### 8. Frontend: Electron IPC 注册

**文件**: `packages/electron/src/main.ts`（如已有 IPC handler 注册）

- 注册 `git:status` channel，转发到 `/api/git-status`

## 关键文件

| 文件 | 改动类型 |
|------|----------|
| `packages/backend/src/services/git-state-service.ts` | 新增 2 个方法 |
| `packages/backend/src/routes/history-routes.ts` | 新增端点 + 4 个端点加 503 检查 |
| `packages/backend/src/routes/map.ts` | 3 处 auto-commit 改用 autoCommitIfAvailable |
| `packages/backend/src/routes/chat.ts` | 4 处 auto-commit 改用 autoCommitIfAvailable |
| `packages/backend/src/routes/share.ts` | 2 处 auto-commit 改用 autoCommitIfAvailable |
| `packages/frontend/src/utils/platform.ts` | 新文件 |
| `packages/frontend/src/services/api.ts` | 新增 1 个 API 函数 |
| `packages/frontend/src/components/Layout/Layout.tsx` | 启动时 git 检测 + 传递 prop |
| `packages/frontend/src/components/HistoryPanel/HistoryPanel.tsx` | 新增 gitAvailable prop + 不可用 UI |

## 验证步骤

1. **编译**: `npm run build` 确保全量编译通过
2. **后端单元测试**:
   - `GitStateService.isGitAvailable()` 正常环境返回 true
   - `GitStateService.autoCommitIfAvailable()` mock git 不可用时返回 null
   - `GET /api/git-status` 返回正确结果
   - 历史端点 git 不可用时返回 503
3. **前端单元测试**: `detectPlatform()`、`getGitDownloadUrl()` 各平台
4. **全量测试**: `cd packages/backend && npm run test:all`
5. **手动验证**: 卸载/重命名 git → 点击历史管理 → 确认提示界面显示 → 下载链接正确 → 恢复 git → 重启后历史功能正常
