# 实现计划：去掉系统默认 LLM 配置 + 移除多步生成

> 实施复核（当前 dev）：runtime LLM 请求已统一解析用户连接，设置不再提供“系统默认 LLM”；新配置只允许 `simple` / `single-file`，旧 `multi-step` 经 pure migration 映射为 `single-file`。未配置模型时聊天发送被前端截获并显示配置引导；与原计划中“发送按钮 disabled”的细节不同，按钮仍可点以显示这条引导回应。相关代码/测试见 `packages/backend/src/services/config-service.ts`、`packages/backend/src/services/migration/pure.ts`、`packages/frontend/src/components/ChatPanel/ChatPanel.tsx` 和 `ChatPanel.test.tsx`。

## Context

当前代码有两套 LLM 配置路径：
1. **环境变量**（`LLM_API_KEY` / `LLM_MODEL` 等）→ `config.llm` 对象，被 `chat.ts` 和 `replay-routes.ts` 直接使用
2. **用户配置**（`config.json` → `ConfigService.getEffectiveLLMConfig()`），被 `agent-flow.ts` 和 `ipc-handlers.ts` 使用

UI 上有"使用系统默认 LLM"选项（`activeLlm === undefined` 时选中），但实际**没有任何地方**把环境变量作为"系统默认"注入到 `getEffectiveLLMConfig()` 中——选"系统默认"等于没有 LLM 可用。

用户需求：
- 删除环境变量 LLM 默认值，所有路径统一走 `getEffectiveLLMConfig()`
- UI 去掉"使用系统默认 LLM"选项
- 彻底移除 `multi-step` 介绍页生成模式（UI + 后端代码 + system prompt）
- 未配置 LLM 时聊天框前端拦截 + 引导去配置

---

## 改动清单

### 1. 删除环境变量 LLM 默认值

**`packages/backend/src/config.ts`**
- 删除 `config.llm` 整个对象（protocol/provider/model/apiKey/baseUrl/timeoutSeconds）
- 只保留 `config.port`、`config.dataDir`、`config.enableReplayApi`、`config.enableDebugCommits`、`config.auth`
- 删除 LLM_TIMEOUT_SECONDS 环境变量读取

**`packages/electron/src/main.ts`**
- 删除 `llmDefaults` 对象
- `registerIpcHandlers()` 不再接受 `llmDefaults` 参数

**`packages/electron/src/ipc-handlers.ts`**
- `registerIpcHandlers` 函数签名去掉 `llmDefaults` 参数
- 删除 `llmDefaults.timeoutSeconds` 和 `llmDefaults.model` 的引用
- timeout 改为常量 `DEFAULT_TIMEOUT_SECONDS = 300`

### 2. chat.ts / replay-routes.ts 统一走 getEffectiveLLMConfig()

**`packages/backend/src/routes/chat.ts`**
- `agentInput.llmConfig` 不再从 `config.llm.*` 构建
- 改为先 `configService.getEffectiveLLMConfig(userId)`，然后从返回值构建 `llmConfig`
- timeout 使用常量
- 删除 `config.llm.model` / `config.llm.timeoutSeconds` 等引用

**`packages/backend/src/routes/replay-routes.ts`**
- 同上，改为 `configService.getEffectiveLLMConfig(userId)`

### 3. 移除 multi-step 模式

#### Shared schema
**`packages/shared/src/schemas/config.ts`**
- `ContentGenConfigSchema` 的 enum 从 `["simple", "multi-step", "single-file"]` 改为 `["simple", "single-file"]`
- 写数据迁移：已保存的 `multi-step` 值 → `single-file`

#### 前端
**`packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx`**
- 删除"多步生成"按钮（`introMode === "multi-step"` 分支）
- 只保留"单步生成"和"单文件生成"
- state 类型从 3 选项改为 2 选项

**`packages/frontend/src/services/api.ts`**
- `apiUpdateContentGen` 的 `content_gen.intro_generation_mode` 类型改为 `"simple" | "single-file"`

#### 后端 system prompt
**`packages/backend/src/agents/context.ts`**
- 删除 `MULTI_STEP_INTRO_PROMPT` 常量（约 55 行）
- `buildSystemPrompt` 函数：去掉 `introGenerationMode === "multi-step"` 分支，只保留 simple 和 single-file
- 参数类型从 `"simple" | "multi-step" | "single-file"` 改为 `"simple" | "single-file"`

#### 后端 tools.ts
**`packages/backend/src/agents/tools.ts`**
- `createAgentTools` 参数 `introGenerationMode` 类型改为 `"simple" | "single-file"`
- 删除 `introGenerationMode === "multi-step"` 分支（约 200 行 generate_viz + create_intro_page 工具定义）
- 保留 `single-file` 分支中的 `plan_intro_page` 工具
- 从 MAP_DIRTY_TOOLS 中删除 `"generate_viz"` 和 `"create_intro_page"`

#### 后端 agent-flow.ts
- 删除 multi-step 进度追踪变量（`multistepVizTotal` / `multistepVizCurrent`）
- 删除 `part.toolName === "generate_viz"` 和 `part.toolName === "create_intro_page"` 的 step_progress 事件
- `introGenerationMode` 类型改为 `"simple" | "single-file"`

#### 后端 guard.ts
- 删除 `guardGenerateViz` 函数
- 删除 `guardCreateIntroPage` 函数
- `guardForTool` switch 中删除 `generate_viz` 和 `create_intro_page` 分支

#### 测试文件
- 删除 `packages/backend/src/test-real/51-multistep-light-rectilinear-real.test.ts`
- 删除 `packages/backend/src/test-real/52-multistep-newton-second-law-real.test.ts`
- 删除 `packages/backend/src/test-real/53-multistep-water-cycle-real.test.ts`
- 修改 `packages/backend/src/agents/agent-flow.test.ts` 中的 multi-step 测试（删除或改为 single-file）
- 修改 `packages/backend/src/test-cases/_runner/run-case.ts` 和 `test-real/_helpers.ts` 中的 `multi-step` 引用

### 4. UI 去掉"使用系统默认 LLM"选项

**`packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx`**
- 删除"使用系统默认 LLM"单选条（`activeLlm === undefined` 分支，约 30 行）
- 如果没有任何 LLM 配置，显示提示："请添加 LLM 配置以使用 AI 功能"
- 如果有多个 LLM 配置但未设置 active_llm，列表中首个自动视为 active（或显示"未选择"提示）

### 5. 未配置 LLM 时前端拦截聊天

**`packages/frontend/src/components/ChatPanel/ChatPanel.tsx`**
- 新增 state: `llmConfigured: boolean`（默认 true，乐观加载）
- 在组件挂载时调用 `apiGetConfig(USER_ID)` 检查 `active_llm` 是否有值
- 当 `llmConfigured === false` 时：
  - textarea placeholder 显示"请先配置 LLM..."
  - 发送按钮 disabled
  - 显示引导提示条："⚠️ 未配置 LLM，请先在设置中添加 LLM 配置" + "前往设置" 按钮
  - "前往设置"按钮触发 `onOpenSettings` 回调

**`packages/frontend/src/components/Layout/Layout.tsx`**
- 传递 `onOpenSettings` prop 给 ChatPanel：`() => setSettingsOpen(true)`

**引导词拦截**：
- 当 `llmConfigured === false` 时跳过 guidance 请求，直接显示 `FALLBACK_GUIDANCE`
- 这是最小侵入方案——引导词已经有 fallback，不需要额外后端改动

### 6. 数据迁移

**`packages/backend/src/services/data-migrators.ts`**
- 在 `upgradeSingleConfigData` 中增加检查：如果 `content_gen.intro_generation_mode === "multi-step"`，改为 `"single-file"`
- 无需递增 `CURRENT_DATA_VERSION`（因为 multi-step 在 single-file 出现后才添加，且 single-file 兼容 multi-step 的所有数据）

---

## 关键文件列表

| 文件 | 改动类型 |
|---|---|
| `packages/backend/src/config.ts` | 删除 config.llm |
| `packages/electron/src/main.ts` | 删除 llmDefaults |
| `packages/electron/src/ipc-handlers.ts` | 删除 llmDefaults 参数 |
| `packages/backend/src/routes/chat.ts` | 改走 getEffectiveLLMConfig() |
| `packages/backend/src/routes/replay-routes.ts` | 改走 getEffectiveLLMConfig() |
| `packages/shared/src/schemas/config.ts` | 删除 multi-step enum |
| `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx` | 删除系统默认选项 + 删除多步生成按钮 |
| `packages/frontend/src/components/ChatPanel/ChatPanel.tsx` | 新增 LLM 检查 + 拦截 |
| `packages/frontend/src/components/Layout/Layout.tsx` | 传 onOpenSettings 给 ChatPanel |
| `packages/backend/src/agents/context.ts` | 删除 MULTI_STEP_INTRO_PROMPT |
| `packages/backend/src/agents/tools.ts` | 删除 generate_viz + create_intro_page |
| `packages/backend/src/agents/agent-flow.ts` | 删除 multi-step 追踪 |
| `packages/backend/src/agents/guard.ts` | 删除 guardGenerateViz + guardCreateIntroPage |
| `packages/backend/src/services/data-migrators.ts` | multi-step → single-file 迁移 |
| 3 个 test-real 多步测试文件 | 删除 |

---

## 验证步骤

1. **编译**：`npm run build`（项目根目录）——确保 shared → backend → frontend 编译通过
2. **后端测试**：`cd packages/backend && npm test`——mock 测试全通过
3. **全量测试**：`cd packages/backend && npm run test:all`
4. **手动验证**：
   - 启动应用，未配置 LLM 时聊天框显示拦截提示，发送按钮不可用
   - 点击"前往设置"能打开设置面板
   - 设置面板中没有"使用系统默认 LLM"选项，没有"多步生成"按钮
   - 配置 LLM 后聊天框正常工作
   - 介绍页生成模式只有"单步"和"单文件"两个选项
