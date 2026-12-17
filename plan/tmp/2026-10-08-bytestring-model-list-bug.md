# Bug 追踪：opencode-go 获取模型列表报 ByteString 错（v1.0.0 / 5b64b4f1）

> 现象：新建 LLM 配置（OpenCode Go 预设，openai 协议），输入 sk 开头的 API Key 后点「获取模型列表」：
> `获取模型列表失败：Cannot convert argument to a ByteString because the character at index 7 has a value of 20320 which is greater than 255.`
>
> 结论速览：**根因 = API Key 里混入了非 Latin-1 字符（「你」U+4F60 = 20320）且正好在 key 的第 1 位**；
> 该 bug **没有被任何后续提交修复**——链路代码从 2026-08-20 引入到 HEAD 一字未改，
> 用户在最新版本上不再报错是因为重新输入了干净的 key（错误是输入依赖的）。

## 1. 根因链路

错误文本来自 **undici 的 `webidl.converters.ByteString`**（fetch 规范要求 header 是 ByteString，
即每个字符 ≤ 255）：

- `node_modules/undici/lib/web/fetch/webidl.js:451-471` — `converters.ByteString`，逐字符检查
  `charCodeAt > 255` 就抛 `TypeError`，消息格式与用户看到的**逐字一致**。
- `node_modules/undici/lib/web/fetch/headers.js:389-390` — `Headers.append` 对 name/value 都过这个 converter；
  `fetch(url, { headers })` 填充 init 时必然走到这里。

调用链（本仓库代码）：

1. 前端 `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx:689-697` — 点击
   「获取模型列表」组装 payload，其中 `payload.api_key = apiKey.trim()`（**只 trim 空格，
   不过滤任何非 ASCII 字符**）。
2. `packages/frontend/src/services/api/config.ts:60-77` — `apiListLlmModels` POST 到
   `/api/config/list-models/:userId`。
3. `packages/backend/src/routes/config.ts:298-336` — 路由用 `LLMConfigSchema.safeParse(body)`
   放行（schema 里 `api_key: z.string().optional()`，**无字符集校验**），调 `listAvailableModels`。
4. `packages/backend/src/services/llm/list-models.ts:59-64` — openai 协议分支：
   `headers: { Authorization: \`Bearer ${apiKey}\` }`。
5. `packages/backend/src/services/llm/list-models.ts:136-141` — `fetch(req.url, { method, headers, ... })`。

关键算术：**`"Bearer "` 恰好 7 个字符**。所以 `Authorization` header value 的 index 7
正好是 **API Key 的第 1 个字符**。若 key 以「你」(U+4F60 = 20320) 开头 →
`Bearer 你…` 的 index 7 = 20320 → 抛出用户看到的错误。

（对照：anthropic 的 `x-api-key`、google 的 `x-goog-api-key` 是**裸 key**，同样错误会落在
key 的第 8 个字符（index 7）；"sk-abc你de" 就是 index 6。）

## 2. 复现（已实测）

脚本：`scripts/tmp-repro/repro-bytstring.mjs`（Node v20.19.1，直接 import 编译产物
`packages/backend/dist/services/llm/list-models.js`，起本地 mock /models 端点）。

实测输出：

| 输入（protocol=openai, key=…） | 结果 |
|---|---|
| `sk` | ✅ OK，正常返回模型列表 |
| `sk-ant-12345` | ✅ OK |
| `你好abc`（key 首字符中文） | ❌ **`Cannot convert argument to a ByteString because the character at index 7 has a value of 20320 which is greater than 255.`** ← 与用户报错逐字一致 |
| `sk-abc你de`（openai） | ❌ 同样报错，但 index 13（位置取决于前缀长度） |

Node v22.23.2 上行为相同（`new Headers({Authorization:"Bearer 你"})` 同样抛 index 7），
说明**不是 Node 版本差异**。

用户在 GUI 上看到的文案是 `settings.fetchModelsFailed`（`i18n/zh-CN.json:68`：
"获取模型列表失败：{{error}}"），即 `listAvailableModels` catch 到的 `err.message` 原样透出。

## 3. 为什么"后面的提交修了"——并没有

对 v1.0.0（5b64b4f1，2026-10-01 22:33 提交，22:36 出包）与 dev HEAD（b23c1422）逐项取证：

| 检查项 | 结果 |
|---|---|
| `packages/backend/src/services/llm/list-models.ts` | **两版本文件哈希完全相同**；`git log --all` 显示该文件自 2026-08-20 初始提交引入后**从未被任何提交修改** |
| `packages/backend/src/routes/config.ts` | 最后变更 2026-09-01，在 v1.0.0 **之前**；两版本间无 diff |
| `SettingsPanel.tsx` 的 handleFetchModels | 两版本逐字节一致（diff 中无对应 hunk） |
| `packages/frontend/src/services/api/config.ts` | v1.0.0 后唯一改动是 4f8ff7eb 加的 `visual_review_mode` 字段 |
| `packages/shared/src/schemas/config.ts` | 同上，只加了 visual_review 两个字段 |
| 依赖（Electron 34.5.8 / Node 20.19.1 / undici 锁 6.27.0） | package.json 两版本零变化，lockfile 零变化 |
| v1.0.0 之后的 53 个提交 | 全是 dep-graph / knowledge / visual-review / quiz / plan-link / 提示音，无一个触碰模型列表链路 |

并且在**当前 HEAD 的编译产物上复现了完全相同的错误**——bug 现在仍然存在。

**真实解释**：这个错误是**输入依赖**的。用户这次点「获取模型列表」时，API Key 输入框里
实际内容不是干净的 `sk-…`，而是**以中文「你」开头**的字符串（典型场景：从聊天/网页复制
Key 时把中文句子带进了剪贴板，粘贴后「你…」落在输入框；或中文输入法在组合状态下误提交
了候选词）。重新安装/重试时 Key 是干净的，于是「最新版本没有这个问题了」——
不是被后续提交修掉的，是同样的代码没再踩到那个输入。

## 4. 影响面与修复方向（未实施，待用户确认）

- 同一份被污染的 Key 若保存成功，**聊天链路也会以完全相同的方式失败**
  （`llm.ts` 的 `createModel` 同样拼 `Bearer ${api_key}`）。
- `LLMConfigSchema` 与前端对 `api_key` 都无字符集校验，污染 Key 可以落盘。
- 可选修复（任选/组合）：
  1. **后端** `list-models.ts`（以及 `llm.ts`）在拼 header 前校验 `api_key` 含非 Latin-1 字符，
     给出可读错误（如 "API Key 含有非 ASCII 字符（第 N 个），请检查是否粘贴了多余内容"）；
  2. **前端** SettingsPanel 在保存/获取列表时对 api_key 做同样校验，输入时就拦住；
  3. 至少把 undici 的 ByteString 原文映射成用户可懂的中文提示。

按仓库规范，若实施修复需先写 `BUG:` 前缀复现测试（TDD），且只能在用户明确下达提交指令后
按 kw_tmp_worktree 交付流程 cherry-pick 回 dev。
