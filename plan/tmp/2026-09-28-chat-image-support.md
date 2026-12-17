# 聊天框图片支持：设计 + E2E 用例

日期：2026-09-28 ｜ 状态：实施中（PR1→PR4 一次落地）

## 0. 现状（实证，非猜测）

| 层 | 文件 | 事实 |
|---|---|---|
| 协议 | `packages/backend/src/services/llm/llm.ts` | 4 协议全经 AI SDK `streamText()`：`openai`→`provider.chat()`、`openai-responses`→`provider.responses()`、`anthropic`→`createAnthropic()`、google→手写 `llm-google.ts`（`LanguageModelV3`） |
| 组装 | `chat-service.ts:400 chatStream()` | `messages: {role, content: string, ts}[]`，`content` 永远 string，直透 `streamText` |
| 持久 | `shared/schemas/chat.ts ChatMessageSchema.content: z.string()` | session JSON 纯文本 |
| 接收 | `routes/chat-send-routes.ts:32` | `body.message: string`，空即 400 |
| 发送 | `frontend/services/api/chat.ts apiSendMessage(userId, message: string, …)` | 只发文本 |
| 输入框 | `ChatPanel.tsx:2028` | 单 `<textarea>`，无文件入口、无 paste/drop 监听 |

## 1. 前置问题的答案（已验证）

**Q1：能否从 API 获知模型是否支持图片？不能。** OpenAI/Anthropic 兼容网关的
`GET /v1/models` 只回 `id`，无模态字段；“发张图试错”污染计费且破坏流式。
**唯一可行 = 配置声明**：`LLMConfig.vision?: boolean`（缺席=老配置→放行并 warn；
显式 `false`→拒收并提示去设置页打开；`true`→正常发送）。

**Q2：三协议图片格式是否固有？在线路上各不相同，但用了 AI SDK 就不用手写。**
统一只写一种 AI SDK v6 形态，adapter 各自翻译：

| 协议 | 我们写的（唯一） | adapter 翻出的线格式 |
|---|---|---|
| openai chat | `{type:'image', image: Uint8Array, mediaType}` | `content[]: {type:'image_url', image_url:{url:data:…}}` |
| openai-responses | 同上 | `input[]: {type:'input_image', …}` |
| anthropic | 同上 | `content[]: {type:'image', source:{type:'base64',…}}` |
| google（手写） | 同上→V3 `image-data` part | 需补 `inlineData:{mimeType,data}` 翻译（本方案唯一要写协议代码处） |

`ImagePart` 定义：`node_modules/@ai-sdk/provider-utils/dist/index.d.ts:573`
（`{type:'image', image: DataContent|URL, mediaType?}`）；
注意本仓库 SDK 版本的 V3 user content 是 `TextPart | FilePart`
（`@ai-sdk/provider/dist/index.d.ts:1089`）——图片到 V3 层表现为
`{type:'file', data, mediaType}`，google 手写适配器据此翻译（file→inlineData）。

## 2. 方案（4 个 PR）

### PR1：schema + 存储
- `shared/schemas/chat.ts`：`ChatImageMediaType`（png/jpeg/webp/gif）、
  `ChatImageSchema`（持久元信息 `{id,mediaType,bytes,width?,height?,name?}`）、
  `ChatImageUploadSchema`（请求 `{mediaType,data:base64,name?}`，配额：单张 ≤20MB、单消息 ≤8 张）、
  `ChatMessageSchema += images: default([])`、`ChatRequestSchema += images?`。
  全 optional/带 default → **老会话零迁移**（chat 会话在版本化数据系统之外，不 bump 版本，既有 `tool_results`/`batch_id` 先例）。
- `shared/schemas/config.ts`：`LLMConfigSchema += vision: z.boolean().optional()`
  （缺席=未知→放行；`false`=显式关闭→拒收）。
- 新增 `backend/services/attachment-service.ts`：`attachments/<id>.<ext>` 内容寻址
  （`id = att_<sha256前16hex>`，天然去重），魔数校验（PNG/JPEG/WebP/GIF），
  PNG 从 IHDR 读宽高（JPEG/WebP/GIF 宽高可选缺席），`saveImages/readImage/readImageBytes`。
  session 落盘只存元信息，**永不存 base64**。
- 单测：shared schema 解析/拒绝用例；attachment-service 存取/去重/拒绝非图片/超限。

### PR2：发送链路（后端）
- `frontend/services/api/chat.ts`：`apiSendMessage(…, images?: ChatImageUpload[])` → `params.images`。
- `routes/chat-send-routes.ts`：`body.images` 经 `ChatImageUploadSchema` 校验→
  `attachmentService.saveImages()`→`AgentFlowInput.imageInputs[]`；
  新增 `GET /api/chat/:userId/attachments/:id`（历史回显，`Content-Type` 按 mediaType）。
- `agents/agent-flow.ts`：`AgentFlowInput += imageInputs?: ImageInput[]`
 （`{data: Uint8Array, mediaType, name?}`），用户消息落盘带 `images` 元信息，
  透传给 `chatStream`（含 `retry_without_tools` 重试分支）。
- `services/chat-service.ts`：`chatStream(…, images?)` 末尾可选参数；
  有图时 `content` 从 string 升级为 parts
  `[{type:'text',text}, {type:'image',image: bytes, mediaType}…]`，
  历史消息的 `images[]` 经 attachment-service 读盘还原（缺失→`[图片已丢失]` 占位，不炸整轮）；
  `vision===false` 且有图→抛友好错（agent-flow 现有错误通道 이미存在）。
  无图时组装路径**字节级不变**（600+ 旧用例零冲击）。
- `services/llm/llm-google.ts`：`buildGeminiContents` user 分支处理
  `image-data`→`inlineData`、`image-url`→`fileData`。
- 单测：mock-llm `onCallOptions` 断言 image part 到达；vision=false 拒收；
  google contents 含 inlineData；路由注入 images 落盘+透传。

### PR3：UI
- `ChatPanel`：`pendingImages` state（`{localId,mediaType,dataUrl,base64,name}`）；
  入口=工具栏 `+` 按钮（`<input type=file accept="image/png,image/jpeg,image/webp,image/gif" multiple>`）
  + 粘贴（`onPaste` 读 `clipboardData.files`）；
  rail 缩略图 + 删除；有图即允许发送（文本可空）；发送后清空；
  user 气泡渲染 `msg.images`（刚发送用 dataUrl，历史用
  `getDefaultBaseUrl()/api/chat/${userId}/attachments/${id}`，桌面/服务端双模式已验证该 helper）。
- `SettingsPanel`：LLM 表单加 `vision`（支持图片）checkbox；列表行显示 `· 图片` 徽标。
- i18n：zh-CN/en-US/zh-TW 三套 key。
- 单测：rail 渲染/删除/发送携带 images；vision 开关 payload。

### PR4：E2E + 真机矩阵
见 §3。

## 3. E2E 用例：聊天框加图 → LLM 识字 + 识图

- 夹具 `plan/tmp/e2e-chat-image.png`（由 `scripts/make-e2e-image.mjs` 生成，
  手写 PNG 编码器 + 5×7 点阵字体，零依赖）：
  400×200 白底，黑色点阵大字 `HELLO 168`（识字），红色圆、蓝色矩形、绿色三角（识图：形状+颜色）。
- 提问（`scripts/e2e-chat-image.mjs`，走真实 DEV 后端 HTTP）：
  `请读出图片中的文字，并描述图片里有哪几种几何图形、分别是什么颜色。`
- 断言（大小写/标点归一化后包含即过）：
  1. 含 `hello`（识字）；2. 含 `圆`/`circle` 或 `红`/`red`（识图-圆）；
  3. 含 `矩形`/`rectangle` 或 `蓝`/`blue`；4. 回复非空且无 `error`。
- 矩阵：对两个 DEV 配置各跑一轮（跑前经 `PUT /api/config/:userId/active-llm` 切换，
  跑后恢复原 active）：
  - `OpenCode Go deepseek v4.1 flash`（protocol=openai，即 Chat Completions）
  - `open go muse-spark-1.3-contributor`（protocol=openai-responses，即 Responses）
- vision 旗：E2E 前给两配置写 `vision:true`（经 `PUT /api/config/:userId/llms/:name`），
  语义=“用户已确认模型支持图片”。
