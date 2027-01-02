# Bug: Electron 模式下 LLM 测试连通性返回 "Invalid LLM config: Required"

**日期**: 2026-06-09
**状态**: 已定位根因，待修复

## 现象

在 Electron（桌面端）模式下，LLM 配置已设置且可正常使用，但点击"测试连通性"按钮返回：

```
Invalid LLM config: Required
```

服务端模式下同一操作正常。

## 根因

**前端 `api.ts` 发送参数的方式与 IPC handler 解析参数的方式不匹配。**

### 数据流分析

1. **前端 `apiTestConnectivity`**（[api.ts:254-271](../packages/frontend/src/services/api.ts#L254-L271)）将 LLM 配置字段**展开平铺**到 params 对象中：

   ```typescript
   const payload: Record<string, unknown> = { ...llmConfig };
   if (configName) { payload.use_config_name = configName; }
   await transport.request("config:testLLM", {
     _url: ..., _method: ..., userId,
     ...payload,  // protocol, provider, model, base_url, api_key 全部平铺在顶层
   });
   ```

   实际发送的 params 结构：
   ```json
   {
     "_url": "/api/config/test-llm/user1",
     "_method": "POST",
     "userId": "user1",
     "protocol": "openai",
     "provider": "deepseek",
     "model": "deepseek-chat",
     "base_url": "https://api.deepseek.com",
     "api_key": "sk-xxx",
     "use_config_name": "default"
   }
   ```
   注意：**没有 `config` 键**，LLM 配置字段全部在顶层。

2. **IPC handler**（[ipc-handlers.ts:189-195](../packages/electron/src/ipc-handlers.ts#L189-L195)）却期望 `params.config` 是一个嵌套对象：

   ```typescript
   ipcMain.handle(IpcChannels.CONFIG_TEST_LLM, async (_event, params: Record<string, unknown>) => {
     const config = params.config as Record<string, unknown>;  // ← undefined!
     const parsed = LLMConfigSchema.safeParse(config);         // safeParse(undefined) → "Required"
   });
   ```

   `params.config` 是 `undefined`，`LLMConfigSchema.safeParse(undefined)` 返回 `{ success: false, error: "Required" }`。

3. **HTTP 路由**（[config.ts:148-156](../packages/backend/src/routes/config.ts#L148-L156)）则正确工作，因为 `req.body` **本身就是** LLM 配置对象：

   ```typescript
   const body = req.body as Record<string, unknown>;
   const parsed = LLMConfigSchema.safeParse(body);  // body = { protocol, provider, model, ... } ✓
   ```

### 同类 Bug：CONFIG_UPDATE_LLM

`apiUpdateLLMConfig`（[api.ts:288-303](../packages/frontend/src/services/api.ts#L288-L303)）同样展开平铺 config：

```typescript
const payload = newName ? { ...config, new_name: newName } : config;
await transport.request("config:updateLLM", {
  _url: ..., _method: ..., userId, name,
  ...payload,  // 也是平铺！
});
```

而 IPC handler（[ipc-handlers.ts:153-163](../packages/electron/src/ipc-handlers.ts#L153-L163)）同样期望 `params.config`：

```typescript
const config = params.config as Record<string, unknown>;  // ← 也是 undefined!
```

### 不受影响的：CONFIG_ADD_LLM

`apiAddLLMConfig`（[api.ts:273-286](../packages/frontend/src/services/api.ts#L273-L286)）传 config 为**嵌套键**：

```typescript
await transport.request("config:addLLM", {
  _url: ..., _method: ..., userId, name,
  config,  // ← 作为 params.config 传递 ✓
});
```

所以 `params.config` 有值，IPC handler 正常工作。

## 修复方案

有两种修复方向：

### 方案 A：修改 IPC handler，从 params 直接提取 LLM 配置字段（推荐）

IPC handler 应该像 HTTP 路由一样，直接从 `params` 中解析 LLM 配置，而不是期望嵌套的 `params.config`。

Zod 的 `safeParse` 默认会**剥离未声明的字段**（strip unknown keys），所以可以直接 `LLMConfigSchema.safeParse(params)`，Zod 会自动忽略 `userId`、`_url`、`_method`、`use_config_name`、`name`、`new_name` 等非 LLM 字段。

**修改内容**：

`CONFIG_TEST_LLM` handler（[ipc-handlers.ts:189-195](../packages/electron/src/ipc-handlers.ts#L189-L195)）：

```typescript
// 修改前：
const config = params.config as Record<string, unknown>;
const useConfigName = params.use_config_name as string | undefined;
const parsed = LLMConfigSchema.safeParse(config);

// 修改后：
const useConfigName = params.use_config_name as string | undefined;
const parsed = LLMConfigSchema.safeParse(params);  // 直接解析 params，Zod 自动过滤非 LLM 字段
```

`CONFIG_UPDATE_LLM` handler（[ipc-handlers.ts:153-163](../packages/electron/src/ipc-handlers.ts#L153-L163)）：

```typescript
// 修改前：
const config = params.config as Record<string, unknown>;
const newName = params.new_name as string | undefined;
const parsed = LLMConfigSchema.safeParse(config);

// 修改后：
const newName = params.new_name as string | undefined;
const parsed = LLMConfigSchema.safeParse(params);  // 直接解析 params
```

**优点**：改动最小（只改 IPC handler），不需要改前端 api.ts，不影响 HTTP 路由，向后兼容。

### 方案 B：修改前端 api.ts，将 config 作为嵌套键传递

将 `apiTestConnectivity` 和 `apiUpdateLLMConfig` 改为像 `apiAddLLMConfig` 一样，把 config 作为 `config` 键传递：

```typescript
// apiTestConnectivity:
await transport.request("config:testLLM", {
  _url: ..., _method: ..., userId,
  config: llmConfig,  // 嵌套传递
  use_config_name: configName,
});

// apiUpdateLLMConfig:
await transport.request("config:updateLLM", {
  _url: ..., _method: ..., userId, name,
  config,               // 嵌套传递
  new_name: newName,
});
```

**但此方案有风险**：HTTP 路由的 `req.body` 是整个请求体，如果 body 中有 `config` 嵌套键，`LLMConfigSchema.safeParse(body)` 会尝试将 `{ config: {...} }` 解析为 LLM 配置，必然失败（因为 `config` 不是 `protocol`/`provider` 等 LLM 字段）。所以改前端时还必须改 HTTP 路由来适配，**违反双模式不可互伤原则**。

**结论：方案 A 更安全。**

## 验证步骤

1. 写一个针对 IPC handler 的失败测试（mock），验证 `params.config` 为 undefined 时 safeParse 返回 "Required"
2. 修改 IPC handler
3. 写测试验证修复后 `LLMConfigSchema.safeParse(params)` 正确提取 LLM 配置
4. 跑全量测试 `cd packages/backend && npm run test:all`
5. 在 Electron 模式下手动验证"测试连通性"按钮

## 关键文件

| 文件 | 作用 |
|---|---|
| [packages/electron/src/ipc-handlers.ts](../packages/electron/src/ipc-handlers.ts) | IPC handler 定义，**需修改** |
| [packages/frontend/src/services/api.ts](../packages/frontend/src/services/api.ts) | 前端 API 函数，发送参数的方式 |
| [packages/backend/src/routes/config.ts](../packages/backend/src/routes/config.ts) | HTTP 路由，正确解析 body |
| [packages/shared/src/schemas/config.ts](../packages/shared/src/schemas/config.ts) | LLMConfigSchema 定义 |
| [packages/frontend/src/services/ipc-transport.ts](../packages/frontend/src/services/ipc-transport.ts) | ElectronTransport 实现 |
| [packages/frontend/src/services/transport.ts](../packages/frontend/src/services/transport.ts) | Transport 接口定义 |
