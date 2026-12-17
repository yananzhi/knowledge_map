# Cached LLM 测试设计

> **文档状态：✅ 已全面实现**（2026-06 审计）
> 代码与文档高度一致。唯一扩展：代码额外传入 `introModelOverride`/`quizEvalModelOverride`/`reviewModelOverride` 三个 override 注入点，确保工具内部 LLM 调用也能被录制/回放。

## 解决的问题

真实 LLM 测试每次运行都要调用 API，存在两个痛点：

1. **Token 成本高**：每次跑测试都消耗真实 token，尤其是多轮对话的用例
2. **速度慢**：网络请求 + LLM 推理，每个用例耗时数秒到数十秒
3. **结果不确定**：LLM 输出非确定性，同一 prompt 不同次运行可能产生不同回复，导致断言不稳定

核心思路：**首次运行录制 LLM 响应，后续运行回放录制结果**。只有在录制不存在或 prompt 变化导致录制失效时，才调用真实 LLM。

## 用法

### 命令

```bash
cd packages/backend

# 默认 mixed-cache-test 模式：有录制回放，无录制调真实 LLM
npm run test:real

# 强制调真实 LLM 并录制
npm run test:real:record

# 强制调真实 LLM，不录制
npm run test:real:force

# 只跑有录制的用例（0 token）
npm run test:real:only-cached
```

# keyless：回放 + 只刷新 prompt_hash（改 prompt 文案后用，不打真机）
npm run test:real:refresh
```

### 五种 realMode

| realMode | 有录制 | 无录制 | 录制 hash 不匹配 | 写盘？ |
|---|---|---|---|---|
| `force-real` | 真实LLM | 真实LLM | 真实LLM | 否 |
| `force-real-and-record` | 真实LLM | 真实LLM | 真实LLM | 是（已迁移用例：断言全过后覆盖；未迁移旧用例：跑完即写；默认串行） |
| `mixed-cache-test`（默认） | 回放录制(0 token) | 真实LLM | 真实LLM | **否**（只验行为，不再隐式自愈） |
| `only-cached` | 回放录制(0 token) | skip | skip | 否 |
| `refresh` | 回放录制(0 token) | skip | **回放录制(0 token)** | 已迁移用例：断言全过后只刷新 `prompt_hash`；未迁移旧用例：只回放不写 |

通过 `TEST_REAL_MODE` 环境变量控制，默认 `mixed-cache-test`。

### 录制文件

位置：`test-cases/{caseId}/recorded-responses.json`（**进 git**；`data-test/` 输出目录才 gitignore）

格式（v2）：

```json
{
  "version": 2,
  "recorded_at": "2026-05-22T02:12:45.397Z",
  "llm_model": "deepseek-chat",
  "prompt_hash": "sha256:732b73...",
  "steps": [
    {
      "user_message": "帮我学习分数",
      "selected_node_id": "math-fraction",
      "rounds": [
        {
          "response": { "toolCalls": [{"toolName": "get_node", "args": {...}}] },
          "toolResults": [
            { "toolName": "get_node", "args": {"node_id": "math-fraction"}, "accepted": true, "result": "success" }
          ]
        },
        {
          "response": { "toolCalls": [{"toolName": "create_node", "args": {...}}] },
          "toolResults": [
            { "toolName": "create_node", "args": {...}, "accepted": true, "result": "success" }
          ]
        },
        {
          "response": { "text": "我已经为你创建了..." }
        }
      ]
    }
  ]
}
```

每个 step 包含：
- `user_message`：用户输入
- `selected_node_id`：选中的知识节点
- `rounds`：LLM 与工具的多轮交互记录
  - `response`：LLM 的输出（toolCalls 或 text）
  - `toolResults`：工具执行结果（仅在 response 含 toolCalls 时存在）

## 主要设计

### 1. Recording Model（录制模型）

**模块**：`test-cases/_runner/recording-model.ts`

核心思路：用代理模式包装真实 `LanguageModelV3`，拦截 `doStream` / `doGenerate` 调用：

```
Recording Model
├── doStream(options)
│   ├── 调用真实 model.doStream()
│   ├── 读取完整 stream，缓存所有 parts
│   ├── 从 parts 提取 text-delta → text, tool-call → toolCalls
│   ├── 构建 RoundRecording 推入 recordedRounds[]
│   └── 用缓存的 parts 构造新的 ReadableStream 返回（对上层透明）
├── doGenerate(options)
│   └── 同理拦截
└── addToolResults(roundIndex, toolResults)
    └── 将工具执行结果关联到指定 round
```

对上层完全透明：`agent-flow.ts` 和 `chat-service.ts` 无需任何修改，Recording Model 就是一个 `LanguageModelV3`。

工具执行结果通过 `onStepResult` 回调收集：`agent-flow.ts` 的 `onStepFinish` 回调中提取每个工具的执行结果（成功/拒绝/拒绝原因），调用 `onStepResult`，由 `run-case.ts` 传入 `recorder.addToolResults()` 写入录制。

### 2. 回放机制

**复用现有 mock 基础设施**：回放时从 `StepRecording.rounds[].response` 提取 `MockLLMResponse`，用 `stepRecordingToMockResponse()` 合并为 `createMockModel()` 的输入。

```
回放路径:
runCase(step) → resolveStepModel → 有录制? → stepRecordingToMockResponse(recording.steps[stepIndex]) → createMockModel → modelOverride
```

### 3. 回放一致性保证

核心原则：**回放时，除了 LLM 返回的是录制好的 response 而非真实 LLM 响应外，所有其它代码路径完全一致。**

一致性保证机制：

1. **同一个入口函数**：录制和回放都调用 `executeAgentFlow()`，使用相同的参数。

2. **modelOverride 是唯一差异点**：
   - 录制时：`modelOverride = recordingModel.model`（包装真实 LLM）
   - 回放时：`modelOverride = createMockModel(recordedResponse)`（返回录制好的 response）
   - `createModel(llmConfig, modelOverride)` 当 modelOverride 存在时直接返回

3. **工具执行路径不变**：`createAgentTools` + `wrapTools`（Guard + LoopBreaker）+ 真实文件写入。

4. **Agent 循环机制不变**：`streamText` + `prepareStep` + `onStepFinish` 走相同路径。

5. **mockLLM 不依赖输入决定输出**：只依赖 `callIndex` 顺序。Guard/LB 拒绝不影响 mockLLM 返回哪个 response，但影响文件系统状态。

6. **录制 toolResults 的作用**：回放时对比实际工具结果与录制中的工具结果，检测 divergence（不中断执行，输出 warning）。

代码路径对比：

```
                         录制                              回放
executeAgentFlow()      同一函数 ✓                       同一函数 ✓
├─ buildAgentContext    同 ✓                             同 ✓
├─ createAgentTools     同 ✓                             同 ✓
├─ wrapTools(guard+LB)  同 ✓                             同 ✓
├─ chatService.chatStream
│  ├─ model             recordingModel(包装真实LLM)       mockModel(返回录制response)
│  ├─ streamText        同 ✓                             同 ✓
│  ├─ prepareStep       同 ✓                             同 ✓
│  └─ onStepFinish      同 ✓ + 调用onStepResult记录       同 ✓ + 调用onStepResult对比
├─ tool execution       真实执行 ✓                       真实执行 ✓
├─ Guard check          同 ✓                             同 ✓
├─ LoopBreaker check    同 ✓                             同 ✓
└─ filesystem writes    真实写入 ✓                       真实写入 ✓
```

### 4. Divergence 检测

回放时，`onStepResult` 回调对比每个工具执行结果与录制中的结果：

- `accepted` 不同：录制时被 Guard/LB 拒绝，但回放时被接受（或反之）
- `result` 不同：录制时成功但回放时失败（或反之）

Divergence 场景：
- Guard 规则变更（如 `UNICODE_MATH_PATTERN` 扩展）
- LoopBreaker 参数变更（如 `maxConsecutiveSameTool` 从 3 改为 5）
- 工具实现变更

Divergence 检测帮助发现"代码路径偏移"——当 Guard/LB 在回放时做出与录制不同的决定，说明代码或规则已变更。

### 5. Prompt Hash（失效检测）

**模块**：`recording-model.ts` → `computePromptHash()`

对 `BASE_SYSTEM_PROMPT` + 所有 tool 的名称和 `inputSchema` + Guard 关键常量 + LoopBreaker 配置做 SHA-256。录制时保存 hash，回放时重新计算对比：

- hash 匹配 → 录制有效，可回放
- hash 不匹配 → 录制失效，需重新调真实 LLM

Hash 覆盖范围：
- system prompt（`BASE_SYSTEM_PROMPT`）
- tool 定义（名称 + inputSchema）
- Guard 配置（`CREATE_NODE_LIMIT`, `UNICODE_MATH_PATTERN.source`, `SENSITIVE_KEYWORDS`）
- LoopBreaker 配置（`maxConsecutiveSameTool`, `maxIdenticalCalls`）

只 hash 静态部分，不 hash 动态上下文（知识地图状态等），避免因无关变化导致录制频繁失效。

### 6. 写入策略：只写成功录制

录制仅在 `runCase` 完整执行无错误后才写入磁盘。失败/异常时不保存，避免损坏的录制污染回放结果。

### 7. modelOverride 注入点

录制/回放通过 `runCase` 的 `modelOverride` 参数注入，复用了已有的模型替换机制，不需要修改 `agent-flow.ts` 或 `chat-service.ts`。

```
runCase(step)
  ├── force-real: 不设 modelOverride（走真实 LLM）
  ├── mixed-cache-test + 有录制: modelOverride = createMockModel(stepRecordingToMockResponse(recording))
  ├── mixed-cache-test + 无录制: modelOverride = createRecordingModel(llmConfig)
  └── only-cached + 无录制: throw SkipCaseError
```

## 涉及模块

| 模块 | 作用 |
|------|------|
| `test-cases/_runner/recording-model.ts` | 录制模型、v2 录制格式、工具结果捕获、prompt hash、SkipCaseError |
| `test-cases/_runner/run-case.ts` | resolveStepModel() 决策逻辑、trySaveRecording()、divergence 检测 |
| `test-real/_helpers.ts` | runRealCase() 封装、模糊断言（assertHasHtmlInTree 等） |
| `test-cases/_runner/generate-real-tests.ts` | 自动生成 real 测试文件模板 |
| `test-cases/_runner/cli.ts` | CLI 支持 --real-mode 参数、录制状态显示 |
| `test-cases/_runner/run-all-real.ts` | 批量运行，传递 TEST_REAL_MODE |
| `agents/agent-flow.ts` | onStepResult 回调：提取工具执行结果 |
