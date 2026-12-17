# #9 日志清理 — 执行计划

## 目标

扫描所有日志输出，清理不适合产品化的内容：API Key、内部路径、调试 verbose 信息。确保产品发布后日志不泄露敏感信息。

## 清理标准

| 类别 | 标准 | 处理方式 |
|---|---|---|
| API Key / Secret | 绝对不能出现在日志中 | 脱敏（只显示前4位 + ***）或删除 |
| 用户数据路径 | 不暴露完整本地路径 | 只显示相对路径或文件名 |
| LLM 请求/响应体 | 不记录完整请求和响应 | 只记录元信息（model、token 数、耗时） |
| 调试 verbose 日志 | 产品化构建中不应输出 | 删除或改为 debug 级别（可关闭） |
| 错误日志 | 保留，但脱敏 | 保留 error.message，去掉 stack 中的内部路径 |

## 执行步骤

### Step 1：扫描所有日志输出点

扫描范围：
- `packages/backend/src/` — `console.log`、`req.log`、`logWarn`、`logError`
- `packages/electron/src/` — `console.log`
- `packages/frontend/src/` — `console.log`、`console.warn`、`console.error`

输出：一份日志清单，标注每个日志的位置、内容、是否需要处理。

### Step 2：逐条审查并分类

对每条日志判断：
- **保留**：错误日志、关键操作日志（启动、关闭、数据迁移）
- **脱敏**：包含敏感信息但日志本身有用
- **删除**：纯调试用途，产品化不需要
- **降级**：改为 debug 级别，产品化默认关闭

### Step 3：重点检查区域

#### 3.1 LLM 相关日志

当前 `[llm-fetch]` 日志会记录完整的 HTTP 请求/响应，包括：
- API Key（在 Authorization header 中）
- 完整的 prompt / system prompt
- LLM 返回的完整文本

**处理**：
- API Key → 脱敏为 `sk-xxxx***`
- 请求体 → 只记录 model 名称 + token 数，不记录完整内容
- 响应体 → 只记录 finish_reason + token 数，不记录完整内容
- 保留一个开发模式开关：`process.env.DEBUG_LLM === "true"` 时才输出完整日志

#### 3.2 文件路径日志

当前日志中可能包含：
- `DATA_DIR` 完整路径（如 `C:\Users\xxx\AppData\...`）
- node 目录路径

**处理**：只显示相对路径（如 `data/default/nodes/math.json`），不显示绝对路径前缀。

#### 3.3 Electron main.ts console-message 转发

当前 `main.ts` 把 renderer 的所有 console 输出转发到 main 终端。产品化后：
- 保留 ERROR 级别转发
- INFO/DEBUG 级别在产品化构建中不转发（或可配置）

### Step 4：实现脱敏工具函数

在 `packages/backend/src/services/logger.ts` 中新增：

```typescript
/** 脱敏 API Key：只显示前4位 */
export function redactApiKey(key: string): string {
  if (!key || key.length <= 8) return "***";
  return key.slice(0, 4) + "***" + key.slice(-4);
}

/** 脱敏文件路径：只保留相对路径 */
export function redactPath(absolutePath: string, dataDir: string): string {
  return absolutePath.replace(dataDir, "<data>");
}
```

### Step 5：验证

1. 全文搜索 `api_key` / `apiKey` / `API_KEY` 在日志中的出现 → 确认已脱敏
2. 全文搜索 `C:\Users` / `/home/` 在日志中的出现 → 确认已脱敏
3. 运行应用，检查终端输出 → 无敏感信息
4. 确认 `DEBUG_LLM=true` 开关可用

## 改动文件

| 文件/目录 | 改动 |
|---|---|
| `packages/backend/src/services/logger.ts` | 新增 redactApiKey / redactPath |
| `packages/backend/src/services/llm.ts` | LLM 日志脱敏 |
| `packages/backend/src/agents/` | 清理调试日志 |
| `packages/backend/src/routes/` | 审查 req.log 输出 |
| `packages/electron/src/main.ts` | console-message 转发降级 |
| `packages/frontend/src/` | 清理 console.log |

## 不做的事情

- ❌ 不删除所有日志——错误日志对排查问题至关重要
- ❌ 不改日志架构——继续用 Fastify logger + logger.ts，不引入新框架
- ❌ 不做日志分级系统——当前项目规模不需要，只做脱敏和清理
