# Seed Data 初始化功能实现计划

## Context

当前新安装的软件首次打开时，用户看到的是 6 个空学科节点（数学、语文、英语、科学、通识、专业知识），没有任何内容页面和聊天会话。这导致新用户无法直观理解软件能做什么。

现有的 `data-default-backup/` 种子数据机制存在多个问题：
- v1 格式（`pages` 数组、无 `_version`），与当前 v6 不兼容
- 包含 API keys（安全隐患）
- 打包后的 Electron 应用路径解析不正确
- 不包含聊天会话
- Server 模式完全没有种子数据机制

**目标**：新安装的软件首次打开时，自带示例数据（地图内容 + 聊天会话），让用户立即看到软件的能力。

## 改动清单

### 1. 创建种子数据提取脚本

**新文件**：`scripts/extract-seed-data.sh`

从 `packages/backend/data/default/` 提取到 `packages/backend/data/seed/`，排除：
- `config.json`（含 API keys）
- `traces/`（~15MB，无演示价值）
- `llm-raw-logs/`（无演示价值）
- `actions.jsonl`、`replay-log.jsonl`（运行时日志）
- `.git/`（data/default 下的 git 目录）
- `_orphan.json`（运行时检测结果）
- 空消息的聊天会话

提取后自动更新 `_index.json` 移除已删除会话的引用。

在根 `package.json` 添加 npm script：`"extract-seed-data": "bash scripts/extract-seed-data.sh"`

### 2. 创建 seed-service.ts

**新文件**：`packages/backend/src/services/seed-service.ts`

核心函数：
- `initSeedData(userId, dataDir, seedDir)` — 当用户 map.json 不存在时，从 seedDir 复制数据到用户目录
  - `overwrite: false` 保证安全
  - 复制后写入干净的 `config.json`（`privacyPolicyAccepted: true`，无 LLM 配置）
  - 创建 `_trash.json`、`_inbox.json`、`_orphan.json`（如果 seed 中没有）
  - 返回 `boolean` 表示是否执行了 seeding

- `resolveSeedDir()` — 解析种子数据目录路径
  1. `SEED_DATA_DIR` 环境变量（Docker/自定义部署）
  2. `resources/seed/`（打包 Electron 应用，backend.js 在 `resources/backend/`）
  3. `packages/backend/data/seed/`（开发模式，相对源码路径）
  4. 空字符串（无种子数据可用）

### 3. 集成到 Server 模式

**修改**：`packages/backend/src/index.ts`

在 `createApp()` 之后、`app.listen()` 之前添加：
```typescript
import { initSeedData, resolveSeedDir } from "./services/seed-service.js";
const seedDir = resolveSeedDir();
if (seedDir) {
  await initSeedData("default", config.dataDir, seedDir);
}
```

### 4. 集成到 Electron 模式

**修改**：`packages/backend/src/server-main.ts`

同 index.ts，在 `createApp()` 之后添加种子数据初始化。

**修改**：`packages/electron/src/main.ts`

简化 `initDefaultData()`：移除旧的 `data-default-backup` 复制逻辑，只保留 `ensureDir(dataDir)`。种子数据初始化由 backend 进程负责。

### 5. 打包种子数据到 Electron 安装包

**修改**：`packages/electron/electron-builder.yml`

在 `extraResources` 中添加：
```yaml
- from: packages/backend/data/seed
  to: seed
  filter:
    - "**/*"
    - "!**/.git"
    - "!**/.DS_Store"
```

### 6. 调整 .gitignore

**修改**：根 `.gitignore`

当前 `packages/backend/data/` 排除了整个 data 目录。需要添加例外：
```
packages/backend/data/
!packages/backend/data/seed/
```

### 7. 删除旧的 data-default-backup/

**删除**：`data-default-backup/` 目录（v1 格式、含 API keys、已被新机制替代）

### 8. 添加单元测试

**新文件**：`packages/backend/src/services/seed-service.test.ts`

测试用例：
- map.json 已存在时不执行 seeding
- map.json 不存在时复制 seed 数据
- 总是写入干净的 config.json（无 API keys）
- 创建 _trash/_inbox/_orphan 特殊文件
- overwrite:false 不覆盖已有文件
- resolveSeedDir 优先使用 SEED_DATA_DIR 环境变量

## 关键文件

| 文件 | 操作 |
|------|------|
| `scripts/extract-seed-data.sh` | 新建 |
| `packages/backend/src/services/seed-service.ts` | 新建 |
| `packages/backend/src/services/seed-service.test.ts` | 新建 |
| `packages/backend/src/index.ts` | 修改（添加 seed 初始化） |
| `packages/backend/src/server-main.ts` | 修改（添加 seed 初始化） |
| `packages/electron/src/main.ts` | 修改（简化 initDefaultData） |
| `packages/electron/electron-builder.yml` | 修改（添加 seed 到 extraResources） |
| `.gitignore` | 修改（添加 seed 例外） |
| `data-default-backup/` | 删除 |
| `package.json`（根） | 修改（添加 extract-seed-data script） |

## 复用的现有代码

- `fs-extra.copy()` — 已在 `initDefaultData` 中使用
- `UserConfigSchema.parse()` — 生成干净的默认 config
- `CURRENT_DATA_VERSION` — 确保 config 版本号正确
- `logInfo`/`logWarn` from `logger.ts` — 服务层日志

## 验证步骤

1. 运行 `npm run extract-seed-data`，确认 `packages/backend/data/seed/` 生成且不含 config.json、traces/、llm-raw-logs/
2. 运行 `npm test`，确认 seed-service 测试通过
3. 删除 `packages/backend/data/default/`，重启 backend，确认 default 用户从 seed 数据初始化
4. 确认初始化后的 default 用户有地图内容、HTML 页面、聊天会话
5. 确认 config.json 不含 API keys，`privacyPolicyAccepted: true`
6. 运行 `npm run build` 全量编译通过
7. 运行 `npm run test:all` 全量测试通过
