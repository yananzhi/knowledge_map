# Plan: Unified Cross-Platform Test Runner Script

## Context

项目有 7 类测试分布在不同包中，每个包有各自的运行命令和框架。需要一个统一的 Node.js 脚本 `scripts/test.js`，支持：
1. 按参数单独调用每一类测试
2. `smoke` 套件：全量排除 backend real LLM 真实调用 + frontend e2e
3. `all` 套件：包含所有测试（real LLM 用 mixed-cache-test 模式，e2e 自动管理后端生命周期）

## 命令设计

```bash
node scripts/test.js <target> [options]

# 单项测试
node scripts/test.js shared              # shared 包 schema 测试 (~0.5s)
node scripts/test.js backend             # backend mock + 单元/集成 (~70s)
node scripts/test.js backend-mock        # 只跑 mock 用例
node scripts/test.js backend-real        # real LLM mixed-cache-test
node scripts/test.js backend-real-record # real LLM + 录制
node scripts/test.js backend-real-force  # real LLM，不录制
node scripts/test.js frontend            # 前端组件测试 (~16s)
node scripts/test.js e2e                 # Playwright e2e（自动启停后端）
node scripts/test.js electron            # Electron 包测试 (~0.5s)

# 组合套件
node scripts/test.js smoke               # 全量 - real LLM 真实调用 - e2e (~90s)
node scripts/test.js all                 # smoke + real LLM mixed-cache-test

# 选项
--no-stop-backend    # e2e 跑完后不关后端（开发时复用）
```

## 实现方案

### 单文件：`scripts/test.js`

纯 Node.js ESM 脚本，无额外依赖。核心结构：

```js
#!/usr/bin/env node

// 1. 解析参数
// 2. dispatch 到对应 runner 函数
// 3. 每个 runner 用 child_process.spawn 执行对应 npm 命令
// 4. 汇总结果，打印表格，设退出码
```

### 关键设计

#### 1. 进程管理（e2e 用）

e2e 测试需要后端运行。脚本自动管理后端生命周期：

```js
async function startBackend() {
  // spawn: npx tsx src/index.ts（在 packages/backend/ 下执行）
  // 轮询 http://127.0.0.1:3001/api/health 直到 200
  // 超时 30s 则报错退出
}

async function stopBackend() {
  // 找到 3001 端口的进程并 kill
  // 跨平台：用 netstat + taskkill（Windows）或 lsof + kill（Unix）
}
```

- 前端 dev server 由 Playwright `webServer` 配置自动管理，不需要脚本处理
- seed data 由 backend 启动时 `initSeedData` 自动初始化，不需要额外步骤
- 默认跑完 e2e 后自动关后端；`--no-stop-backend` 可保留

#### 2. 跨平台端口查找/进程 kill

```js
function findAndKillProcessOnPort(port) {
  if (process.platform === "win32") {
    // netstat -ano | findstr ":3001 " | findstr "LISTENING" → 取 PID → taskkill /pid PID /f
  } else {
    // lsof -ti:3001 | xargs kill
  }
}
```

#### 3. 串行执行 + 汇总

每个 test target 返回 `{ name, passed, failed, durationMs }`，串行跑完后打印汇总表：

```
┌──────────────────┬────────┬────────┬──────────┐
│ Suite            │ Passed │ Failed │ Duration │
├──────────────────┼────────┼────────┼──────────┤
│ shared           │    100 │      0 │    0.5s  │
│ backend          │   1081 │      0 │   70.2s  │
│ frontend         │    425 │      0 │   16.0s  │
│ electron         │     20 │      0 │    0.5s  │
├──────────────────┼────────┼────────┼──────────┤
│ TOTAL            │   1626 │      0 │   87.2s  │
└──────────────────┴────────┴────────┴──────────┘
```

#### 4. 命令映射

| target | 实际执行的命令 | cwd |
|---|---|---|
| `shared` | `node --import tsx --test src/**/*.test.ts` | `packages/shared` |
| `backend` | `node --import tsx scripts/run-tests.ts` | `packages/backend` |
| `backend-mock` | `node --import tsx scripts/run-tests.ts --scope cases` | `packages/backend` |
| `backend-real` | `node --import tsx scripts/run-tests.ts --scope real --real-mode mixed-cache-test` | `packages/backend` |
| `backend-real-record` | `node --import tsx scripts/run-tests.ts --scope real --real-mode force-real-and-record` | `packages/backend` |
| `backend-real-force` | `node --import tsx scripts/run-tests.ts --scope real --real-mode force-real` | `packages/backend` |
| `frontend` | `npx vitest run` | `packages/frontend` |
| `e2e` | startBackend() → `npx playwright test` → stopBackend() | `packages/frontend` |
| `electron` | `node --import tsx --test src/**/*.test.ts` | `packages/electron` |
| `smoke` | shared → backend → frontend → electron | 各自 cwd |
| `all` | smoke → backend-real | 各自 cwd |

#### 5. 无参数时打印用法

```
Usage: node scripts/test.js <target> [options]

Targets:
  shared              Shared package schema tests (~0.5s)
  backend             Backend unit/integration + mock tests (~70s)
  backend-mock        Backend mock test cases only
  backend-real        Backend real LLM tests (mixed-cache-test)
  backend-real-record Backend real LLM tests + record
  backend-real-force  Backend real LLM tests, no record
  frontend            Frontend component tests (~16s)
  e2e                 Frontend E2E tests (auto-starts backend)
  electron            Electron package tests (~0.5s)

Suites:
  smoke               All except backend-real + e2e (~90s)
  all                 Smoke + backend-real (mixed-cache-test)

Options:
  --no-stop-backend   Keep backend running after e2e (for development)
```

### 关键文件

- **新建**: `scripts/test.js` — 统一测试脚本
- **不修改**: 任何现有测试文件或 package.json

### 验证

```bash
# 1. 无参数打印用法
node scripts/test.js

# 2. 单项测试
node scripts/test.js shared
node scripts/test.js backend
node scripts/test.js frontend
node scripts/test.js electron

# 3. smoke 套件
node scripts/test.js smoke

# 4. e2e（需确认后端能自动启停）
node scripts/test.js e2e

# 5. 确认退出码：故意跑一个会失败的场景，检查退出码非 0
```
