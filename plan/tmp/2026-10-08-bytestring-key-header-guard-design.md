# 正交设计：API Key 非 Latin-1 字符导致「获取模型列表」ByteString 报错

> 任务：修复 v1.0.0（5b64b4f1）报告的 bug——opencode-go 预设输入 Key 后点「获取模型列表」
> 报 `Cannot convert argument to a ByteString because the character at index 7 has a value
> of 20320 which is greater than 255`。
> 根因（已复现实测）：`buildListModelsRequest` 把 api_key 拼进 `Authorization: Bearer <key>`
> 等 header；undici 的 webidl converter 要求 header 值每字符 ≤255，key 首字符是中文「你」
> (U+4F60=20320) 时，`"Bearer "` 正好 7 字符 → index 7 = 20320，错误无法被用户理解。

## 正交维度（互相独立、不塌缩）

| # | 维度 | 取值 | 说明 |
|---|---|---|---|
| A | 触发字符类别 | CJK 汉字（你） / 其他 >255（emoji 😀，UTF-16 代理对，两个码元都 >255） / **不触发**：Latin-1 补充字符（ä U+00E4=228）/ 纯 ASCII | 分类依据是 charCode 而非视觉；Latin-1 是合法 ByteString，不能误伤 |
| B | 坏字符在 key 中的位置 | 第 1 个（用户案例，header index 7） / 中部 / 末尾 | 位置只影响报错 index，不影响是否触发 |
| C | 协议（header 形态） | openai / openai-responses（`Bearer ` 前缀） / anthropic（`x-api-key` 裸 key） / google（`x-goog-api-key` 裸 key） | 校验必须协议无关（统一在构造请求前） |
| D | 调用层级 | 纯函数 `buildListModelsRequest`（抛错） / 集成 `listAvailableModels`（返回 `{ok:false,error}` 且**不发请求**） | 两层都要有断言；集成层验证 try/catch 透传 + 短路（fetch 不被调用） |
| E | 回归面 | 现有 20+ 用例：ASCII key 各协议正常构造 / `api_key: undefined`（apiKey=""）不触发 / proxy_url 无效时报错顺序不变 | 保证校验不误伤 |
| F | 错误信息质量 | 含出问题的字符「你」、第几个字符（以 key 为基准 1-based）、可行动建议；明确**不**泄露 undici 原文 ByteString | 信息可操作是修复的目的本身 |

## 组合与用例选择

- A×C：每种触发字符类别至少覆盖 1 种协议；`你` 覆盖 openai（用户案例）+ anthropic + google；emoji 覆盖 openai（代理对边界）。
- B：key[0]（主案例，断言报错文本里的位置）；key 中部用 anthropic（断言抛错即可）。
- 不触发类：ASCII key 每个协议构造成功（E 已覆盖大部分，补一条 Latinate key）；`sk-abcäde` 显式 Latin-1 边界。
- D：`listAvailableModels` + mock fetch 断言 `{ok:false}`、error 为友好中文、`calls.length === 0`（校验在 fetch 前短路，不打网络）。
- E：`api_key: undefined` → 正常发请求（现有行为保持）。

## 实现方案（Step 4 预览）

共享 guard 落在 `packages/backend/src/services/llm/llm.ts` 并导出
`assertApiKeyByteSafe`（`list-models.ts` 已从 `llm.js` import 类型，方向自然、无循环）：

1. `assertApiKeyByteSafe(apiKey)`：按**码点**迭代，任一码点/码元 >255 即抛
   带「字符 + 第几个（1-based，以 key 为基准）+ U+hex（padStart 4 位）+ 怎么办」
   的中文 Error。接受/拒绝判定与逐码元版本等价（BMP 码点值即码元值；
   astral/孤立代理的码元恒 >255 且码点恒 >255），仅展示更准（emoji 回显完整、
   位置按用户感知字符数）。Latin-1 补充字符（ä=228 等）合法放行。
2. `buildListModelsRequest` 顶部（拿到 apiKey 后、构造任何 header 前）调用。
   调用点已在 `listAvailableModels` 的 try 内 → 自动转成 `{ok:false, error}`，路由/UI
   原样显示为「获取模型列表失败：API Key 含有…」。
3. `createModel` 顶部（`override` 短路之后）同样调用，`?? ""` 兜底运行时可能为
   `undefined` 的 api_key（类型上必填，但调用方多处 `as any`）。同一中文 key 在
   聊天链路（经 AI SDK 拼 header）会炸出同一 ByteString 原错，审查结论为应修。

## 验收

- 新测试先失败（红）→ 修复后通过（绿）→ pre-commit 全绿（改了 services 共享层 llm.ts）。
- 用户场景复跑：key 以「你」开头 → UI 显示「API Key 含有 HTTP 请求头不支持的字符「你」（第 1 个字符，U+4F60）…」。

## Step 5 审查跟进项（不阻塞本次提交）

- 控制字符（`\n`、`\0`，charCode ≤255 但 undici `isValidHeaderValue` 拒绝）仍穿 guard
  而抛英文原错；粘贴带入换行时用户仍看到天书。后续可扩展 guard 覆盖。
- 集成层（`listAvailableModels` 短路）只覆了 openai + anthropic 两种 header 形态，
  google/openai-responses 仅在 build 层覆盖；短路逻辑协议无关，可接受。
