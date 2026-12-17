# #10 版本号 & 分支策略 — 执行计划

## 目标

1. 所有 package.json 版本号统一为 1.0.0
2. 创建 release/1.0.0 分支和 v1.0.0 tag
3. 在 CLAUDE.md 中写入 release 分支维护原则

## 执行步骤

### Step 1：统一版本号

当前所有 package.json 的 version 都是 `0.1.0`，需要改为 `1.0.0`：

| 文件 | 当前 | 改为 |
|---|---|---|
| `package.json`（根） | `0.1.0` | `1.0.0` |
| `packages/backend/package.json` | `0.1.0` | `1.0.0` |
| `packages/frontend/package.json` | `0.1.0` | `1.0.0` |
| `packages/shared/package.json` | `0.1.0` | `1.0.0` |
| `packages/electron/package.json` | `0.1.0` | `1.0.0` |

### Step 2：在 CLAUDE.md 中写入分支维护原则

在 CLAUDE.md 的"项目规范"部分追加：

```markdown
## Release 分支维护原则

- `release/1.0.0` 分支只合入 bug 修复，不合入新功能
- 新功能在 `dev` 分支开发
- Bug 修复流程：先在 `dev` 分支修复并验证 → cherry-pick 到 `release/1.0.0`
- `release/1.0.0` 的每个 bug 修复提交递增 patch 版本（1.0.1、1.0.2...）
- 只有重大变更才递增 minor 版本（1.1.0），此时创建新的 release 分支
```

### Step 3：创建 release 分支和 tag

```bash
# 从当前 dev 分支创建 release 分支
git checkout dev
git checkout -b release/1.0.0

# 打 tag
git tag -a v1.0.0 -m "Release 1.0.0"

# 推送
git push origin release/1.0.0
git push origin v1.0.0
```

**注意**：这一步在所有 Phase 1-4 任务完成、验收通过后才执行。现在只写计划，不操作。

### Step 4：后续 bug 修复的 cherry-pick 流程

```bash
# 1. 在 dev 分支修复 bug
git checkout dev
# ... 修复 + 测试 + 提交
git commit -m "fix: xxx [test-all:passed]"

# 2. cherry-pick 到 release 分支
git checkout release/1.0.0
git cherry-pick <commit-hash>

# 3. 递增 patch 版本
# 修改所有 package.json version 为 1.0.1
git commit -m "chore: bump version to 1.0.1"
git tag -a v1.0.1 -m "Release 1.0.1 - bug fix"
git push origin release/1.0.0 --tags
```

## 改动文件

| 文件 | 改动 |
|---|---|
| `package.json`（根） | version: "1.0.0" |
| `packages/backend/package.json` | version: "1.0.0" |
| `packages/frontend/package.json` | version: "1.0.0" |
| `packages/shared/package.json` | version: "1.0.0" |
| `packages/electron/package.json` | version: "1.0.0" |
| `CLAUDE.md` | 追加"Release 分支维护原则"章节 |

## 时机

- Step 1-2（改版本号 + 写原则）：可以在 Phase 1 早期做，不影响其他任务
- Step 3（建分支打 tag）：**必须等 Phase 4 验收通过后**，在 #26 CHANGELOG 写完、正式发布前执行
