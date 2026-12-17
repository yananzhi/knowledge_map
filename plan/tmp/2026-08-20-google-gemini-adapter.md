# Google Gemini 适配（方案 A）— 正交设计

> 设计上下文见 docs/架构/Google API的适配.md（调研+PoC 已验证）。本文件只列**正交维度**与**维度→用例映射**，
> 是实施阶段挑选测试用例的依据。用例数不设固定值，按维度覆盖度自适应。

## 实现顺序（TDD，每层先写失败测试）

1. shared schema：protocol 扩 `"google"` + `proxy_url`（`config.ts`）
2. llm-google.ts 适配器（doStream/doGenerate/多轮回填/thinking/generationConfig）
3. proxy-fetch.ts 按 URL 主机拦截的代理 fetch 包装
4. llm.ts createModel google 分支 + LLMConfig 接口扩展
5. data_version V10→V11 + migrator + 版本 schema 映射
6. 前端 preset / SettingsPanel / i18n

## 正交维度表

### A. 协议 schema（packages/shared/src/schemas/config.ts）
| 维度 | 描述 |
|---|---|
| A1 | `program parse protocol="google"` 通过，`protocol` 类型扩为三值 |
| A2 | 回归：openai / anthropic 仍正常解析（含默认值） |
| A3 | 非法 protocol（如 `"gemini"`）仍被拒 |
| A4 | proxy_url 缺省 → undefined（可选字段，不破坏旧配置） |
| A5 | proxy_url 给定 → 原样保留字符串 |
| A6 | LLMConfigFileSchema（.kw-llm.json 导入导出）接受 google 配置（自动受益于引用同一 schema） |
| A7 | UserConfigSchema.llms 内嵌 google 配置可解析 |

### B. createModel 派发（packages/backend/src/services/llm/llm.ts）
| 维度 | 描述 |
|---|---|
| B1 | protocol="google" → 返回实现 LanguageModelV3 的对象（doGenerate/doStream 均为函数） |
| B2 | 返回对象的 providerId / modelId 等于 llmConfig.model |
| B3 | 创建时不强制 api_key（错误延迟到调用期，与 openai/anthropic 一致） |
| B4 | 回归：openai / anthropic 分支行为不变 |

### C. doStream 流式映射（Gemini chunk → AI SDK StreamPart）
| 维度 | 描述 |
|---|---|
| C1 | text chunk → `text-delta`，多 chunk 按序拼接 |
| C2 | text-start / text-end bookkeeping（text-delta 出现前先发 text-start，流末 flush） |
| C3 | functionCall part → `tool-call`（toolCall id/name/input） |
| C4 | part 带 thoughtSignature 时缓存 `toolCallId → signature` |
| C5 | finishReason 映射：STOP→stop / MAX_TOKENS→length / SAFETY、RECITATION→content-filter / TOOL_CALLS→tool-calls / 其余→other |
| C6 | usage 映射：inputTokens / outputTokens / raw 形状对齐 openai 适配器 |
| C7 | 边界：candidates 为空 / parts 为空 / 多 part 混合（text+functionCall 同 chunk） |
| C8 | 流中途异常 → `error` part，finishReason=error |
| C9 | 只有思考占位（空 text）无文本时正常结束不留半截 text |

### D. doGenerate 聚合
| 维度 | 描述 |
|---|---|
| D1 | 多 text 部分聚合为单一文本 |
| D2 | 收集 tool-call 与 finishReason |
| D3 | usage 聚合 |
| D4 | 空/失败响应处理（无 candidates） |

### E. 多轮消息重建（Vercel messages → Gemini contents）
| 维度 | 描述 |
|---|---|
| E1 | system → systemInstruction（role+parts 拼合） |
| E2 | user text → contents user part |
| E3 | assistant text → contents model text part |
| E4 | assistant tool-call → model functionCall + `thoughtSignature`（缓存命中回填） |
| E5 | 缓存未命中 → 降级只发 functionCall（记日志，属性异常路径） |
| E6 | tool result → contents user functionResponse |
| E7 | 并行 tool results 合并进**同一个** user content（Gemini 约定） |
| E8 | 空 content 消息跳过，不产生空 contents 条目 |
| E9 | 简单 prompt（字符串或纯 text）→ 单条 user content（PoC S2/S3 形状） |

### F. thinking 映射
| 维度 | 描述 |
|---|---|
| F1 | thinking_mode="disabled" → thinkingConfig { includeThoughts: false } |
| F2 | thinking_mode="enabled" → { includeThoughts: true, thinkingBudget: budget } |
| F3 | "auto"/缺省 → 不设 thinkingConfig（模型默认） |
| F4 | providerOptions.anthropic.thinking.type="disabled" → disabled |
| F5 | providerOptions.anthropic.thinking.type="enabled" + budgetTokens → enabled+budget |
| F6 | providerOptions.google.thinking 优先于 anthropic（google 原生提供者） |
| F7 | thinkingBudget 边界：缺省→默认值；非法→忽略 |

### G. generationConfig 映射
| 维度 | 描述 |
|---|---|
| G1 | maxOutputTokens ≤ 65536 传给 API；> 65536 省略（防 Gemini 400；api 默认 max 需约束自行生效） |
| G2 | temperature / topP / topK / stopSequences 仅当定义时透传 |
| G3 | tools → Gemini functionDeclarations 形状 |
| G4 | abortSignal → config.abortSignal（SDK 支持，client-only 取消） |
| G5 | 不定义则缺省（0 与 undefined 区分） |

### H. 代理 fetch 路由（proxy-fetch.ts）
| 维度 | 描述 |
|---|---|
| H1 | proxy_url 设置 + google 主机 → 用 undici fetch + ProxyAgent(dispatcher) |
| H2 | 非 google 主机 + proxy → 原 fetch 透传（主机拦截，零副作用别家） |
| H3 | 无 proxy_url → 透传（不 patch 全局） |
| H4 | 自定义 base_url 主机（中转端点）同样走代理 |
| H5 | 多实例安装幂等：重复 createModel 不叠加包装；proxy 移除后恢复原生 fetch |

### I. 错误翻译
| 维度 | 描述 |
|---|---|
| I1 | ApiError（SDK 抛错）→ 适配器上下文可读的错误，携带 status |
| I2 | 流中途 throw → error part + finishReason=error（对 streamText 是合法终止） |
| I3 | 429 配额错误不吞，向上透出（retry fetch 兜底已在上层） |

### J. 前端
| 维度 | 描述 |
|---|---|
| J1 | LLMPreset.config.protocol 类型扩三值；新增 google 预设（gemini 官方端点） |
| J2 | SettingsPanel protocol select 加入 google 选项 |
| J3 | 表单加 proxy_url 输入框；save/test payload 携带 proxy_url |
| J4 | 配置导出/导入 google 配置 round-trip 不断 | 
| J5 | 三语言（zh-CN/zh-TW/en-US）新增 google preset 文案 |

### K. 数据版本兼容
| 维度 | 描述 |
|---|---|
| K1 | CURRENT_DATA_VERSION 10→11，SUPPORTED_DATA_VERSIONS 追加 11 |
| K2 | migrator V10→V11（版本号对齐，无结构迁移，仿 V9→V10），segments：map.json + node.json stamp |
| K3 | 旧 config.json（openai/anthropic、无 proxy_url）迁移后仍可解析 |
| K4 | 升级测试：V10 全数据链升级到 V11 不报错、_version=11 |

## 维度→用例映射（Step 3 落地）

| 覆盖维度 | 测试文件 |
|---|---|
| A1-A7 | `packages/shared/src/schemas/config.test.ts`（shared 层，快） |
| B1-B4 | `packages/backend/src/services/llm.test.ts`（google 分支用例） |
| C,D,E,F,G,I | `packages/backend/src/services/llm/llm-google.test.ts`（fake client 注入，mock 边界） |
| H | `packages/backend/src/services/llm/proxy-fetch.test.ts`（注入 baseFetch 断言 dispatcher/透传） |
| K | `Packages/shared/src/schemas/map.test.ts`（版本断言）+ `data-migrators.test.ts`（V10→V11 升级） |
| J | 前端组件测试 + 手测（preset 卡片渲染、import/export） |

## 高风险维度（评审重点）

- **C5/E4/E5**：thoughtSignature 缓存命中/未命中是功能正确性核心（未命中 400 属已知降级）
- **E7/C8**：并行 tool call 分组、流中异常终止——SSE/并发语义安全
- **G1**：maxOutputTokens 与 Gemini 上限的边界（防 400）
- **H5/I3**：全局 fetch patch 幂等 + 429 不吞
- **K2**：migrator 幂等 + 版本 stamp 别漏 node.json