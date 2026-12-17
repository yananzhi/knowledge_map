# Knowledge World

面向**小学生**的KnowledgeWorld。以**知识地图**（d3.js树状可视化）为核心界面，通过**AI对话**驱动学习、复习和知识管理。不是一个聊天机器人，而是一个能操作知识地图、生成学习内容的Agent。

## 产品形态

Web应用 / 桌面应用（Electron），布局根据设备自动切换：

### 桌面端（PC / Electron）

```
+------------------------------------------+------------------+
|           知识地图 (d3.js)                |   AI 对话框      |
|           占 2/3 宽度                    |   占 1/3 宽度    |
|   - 节点颜色 = 学习状态                  |   - 聊天输入     |
|   - 点击展开/折叠子节点                  |   - SSE流式回复   |
|   - 拖拽/缩放                            |   - Markdown渲染  |
|   - 搜索定位节点                          |   - LaTeX公式    |
+------------------------------------------+------------------+
```

### 移动端（手机浏览器）

```
+------------------------------------------+
|  MobileHeader（标题、返回、重置焦点）     |
+------------------------------------------+
|                                          |
|  内容区（知识地图 / 页面 / 聊天）        |
|  根据底部导航切换视图                    |
|                                          |
+------------------------------------------+
|  MobileBottomNav（地图 / 页面 / 聊天）   |
+------------------------------------------+
```

节点颜色：灰色=未访问，蓝色=学习中，绿色=已掌握，橙色=待复习

## 下载安装

发布包统一从 [GitHub Releases](https://github.com/yananzhi/knowledge_map/releases) 下载：

- Windows：`KnowledgeWorld-<version>-setup.exe`（NSIS 安装程序）
- macOS：`KnowledgeWorld-<version>.dmg`（Universal，当前未签名）

本应用已移除自动增量更新，不会连接任何自动更新服务器。桌面端左侧栏的“检查更新”按钮会直接打开上述 Releases 页面，由用户手动下载新版本。macOS 未签名包首次打开时需右键 → 打开（或在“系统设置 → 隐私与安全性”中选择“仍要打开”）。

## 技术栈

| 层 | 技术 | 说明 |
|----|------|------|
| 语言 | TypeScript（strict, ESM） | 全项目统一 ESM，目标 ES2022 |
| 前端 | React 19 + Vite 6 + d3.js | SPA + KaTeX数学公式 + Markdown渲染 |
| 后端 | Node.js + Fastify 5 + TypeScript | SSE流式推送（fastify-sse-v2） |
| 桌面端 | Electron 34 + electron-builder | IPC传输层，Windows NSIS 安装包 / macOS DMG |
| AI/Agent | Vercel AI SDK v6 (`ai` + `@ai-sdk/openai` + `@ai-sdk/anthropic`) | streamText流式对话，generateText结构化输出 |
| 数据校验 | Zod | 前后端共享Schema，运行时校验+TS类型推导 |
| 存储 | 文件系统（fs-extra） | 无数据库，每用户一个目录 |
| 版本管理 | simple-git | 用户目录git自动commit |
| 测试 | Vitest + node --test + Playwright | mock测试 + 真实LLM录制回放 + E2E |
| 包管理 | npm workspaces | Monorepo `packages/*` |

## Monorepo结构

npm workspace monorepo，根目录 `package.json` 的 `workspaces: ["packages/*"]`。

```
packages/
  shared/     # 前后端共享：Zod Schema + TS类型（MapRoot, KnowledgeNode, Intent, LLMConfig, Quiz, WrongBook, Replay, Share, VersionHistory）
  backend/    # Fastify后端：routes/ services/ agents/ test-cases/ test-real/
  frontend/   # React前端：components/ services/ contexts/
  electron/   # Electron桌面端：main.ts + preload.js + IPC handlers
```

依赖关系：`backend` → `shared`，`frontend` → `shared`，`electron` → `backend` + `shared`。前后端不直接依赖。

## AI Agent架构

### Tool Calling 多轮循环

```
用户输入 + selected_node_id
  → 组装AgentContext → streamText(带tools, maxToolRoundtrips:5)
  → [多轮循环: LLM调用 → tool执行 → 刷新AgentContext → LLM再调用...]
  → SSE(text/tool_call_start/tool_call_end/done)
```

核心设计：
- **无显式意图分类器**：LLM 选择调用哪个 tool 本身就是意图识别
- **多轮自主循环取代 Task 调度**：复杂请求通过 maxToolRoundtrips 自然展开
- **每轮刷新 AgentContext**：tool 执行后刷新 map_summary/selected_node
- **Guard 分层**：外层 wrapTool（Loop Breaker + 确定性校验） + 内层 execute（教育策略 Guard）

### 16个Tools

| # | Tool | 用途 |
|---|------|------|
| 1 | `create_node` | 创建知识节点（可选HTML页面） |
| 2 | `update_mastery` | 更新节点掌握度 |
| 3 | `get_node` | 获取节点详情（可选HTML正文） |
| 4 | `update_status` | 更改节点状态（未访问/已掌握/待复习） |
| 5 | `search_nodes` | 按标签/状态/层级/类型搜索节点 |
| 6 | `record_progress` | 记录学习行为（开始学习/完成页面/测验结果/复习） |
| 7 | `move_node` | 移动节点到新父节点 |
| 8 | `add_relation` | 添加节点间关联边 |
| 9 | `delete_node` | 删除叶子节点 |
| 10 | `edit_html` | 编辑已有HTML（主页面或viz文件） |
| 11 | `update_node` | 更新节点元数据（标签/层级/年级/tags）或HTML |
| 11b | `merge_nodes` | 合并多个同级节点 |
| 12 | `add_intermediate_node` | 在父节点和子节点间插入分组节点 |
| 13 | `plan_intro_page` | 规划介绍页结构（多步模式） |
| 14 | `generate_viz` | 生成可视化HTML（多步模式） |
| 15 | `create_intro_page` | 组装介绍页（多步模式） |
| 16 | `evaluate_quiz_answers` | LLM评估测验答案（两步提交：checkAnswers + evaluateAnswers） |

详细设计见 `docs/核心agent设计/` 目录。

---

## 运行项目

### 前置条件

- Node.js ≥ 18
- npm ≥ 9
- LLM API Key（DeepSeek / OpenAI / Anthropic 等）

### 配置

```bash
cp .env.example .env
# 编辑 .env，至少填入 LLM_API_KEY
```

主要环境变量：

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `LLM_API_KEY` | — | LLM API密钥（必填） |
| `LLM_BASE_URL` | `https://api.deepseek.com` | LLM API地址 |
| `LLM_MODEL` | `deepseek-v4-flash` | 默认模型 |
| `LLM_PROVIDER` | `deepseek` | 提供商 |
| `LLM_PROTOCOL` | `openai` | 协议（openai / anthropic） |
| `BACKEND_PORT` | `3001` | 后端端口 |
| `FRONTEND_PORT` | `5173` | 前端端口 |
| `DATA_DIR` | `./data` | 数据目录 |
| `AUTH_USERNAME` / `AUTH_PASSWORD` | 空（跳过认证） | 可选登录认证 |

### 开发模式（Web）

```bash
# 安装依赖
npm install

# 启动后端
cd packages/backend && npm run dev        # 默认端口 3001

# 启动前端
cd packages/frontend && npm run dev       # 默认端口 5173

# 打开浏览器
# http://localhost:5173
```

也可用一键脚本：

```bash
scripts/start.sh       # Linux
scripts\start.bat      # Windows
```

### 开发模式（Electron桌面端）

```bash
cd packages/electron && npm run dev
```

### 生产构建

```bash
npm run build                          # shared → backend → frontend
cd packages/backend && npm start       # 运行编译后端
# 前端静态文件在 packages/frontend/dist
```

### 构建桌面安装包

```bash
cd packages/electron && npm run pack   # 生成 Windows NSIS 安装包
```

---

## 测试

所有测试命令需在 `packages/backend/` 目录下执行，或用 `-w @knowledge-world/backend` 指定 workspace。

### 录制/回放原理

真实 LLM 测试**不是每次都调用 LLM**。首次运行时会调用真实 LLM 并录制其响应到 `recorded-responses.json`；后续运行默认回放录制结果，0 token 消耗。只有当录制不存在、或 system prompt/tool 定义变化导致 hash 不匹配时，才会调用真实 LLM 并更新录制。录制仅在测试通过时写入磁盘，失败不保存。

### npm 测试命令

| 命令 | 说明 | 预期耗时 |
|------|------|---------|
| `npm test` | 日常开发：跑全部 mock 测试，**不含真实 LLM** | ~11s |
| `npm run test:cases` | 只跑 `src/test-cases/` 目录的用例 | — |
| `npm run test:real` | 真实 LLM 测试（mixed-cache-test 模式：有录制回放，无录制调真实 LLM） | — |
| `npm run test:real:record` | 真实 LLM 测试 + 录制（force-real-and-record 模式） | 取决于LLM响应 |
| `npm run test:real:force` | 真实 LLM 测试，不录制（force-real 模式） | 取决于LLM响应 |
| `npm run test:real:only-cached` | 只跑有录制的用例，无录制则跳过（only-cached 模式） | — |
| `npm run test:all` | 全量：mock + real（mixed-cache-test 模式） | ~55s |

```bash
cd packages/backend

# 日常开发，快速验证
npm test

# 只看测试用例
npm run test:cases

# 跑真实 LLM（默认 mixed-cache-test：优先回放录制，无录制则调真实 LLM）
npm run test:real

# 强制调真实 LLM 并录制
npm run test:real:record

# 强制调真实 LLM，不录制
npm run test:real:force

# 只跑有缓存的用例（0 token）
npm run test:real:only-cached

# 全量跑
npm run test:all
```

从 monorepo 根目录也可用 `-w` 指定：

```bash
npm test -w @knowledge-world/backend
npm run test:all -w @knowledge-world/backend
```

### 真实 LLM 测试模式（realMode）

每个真实 LLM 用例可选以下模式（以单个用例为粒度，通过 `TEST_REAL_MODE` 环境变量控制，默认 `mixed-cache-test`）：

| realMode | 该用例有录制 | 该用例无录制 | 录制 hash 不匹配 | 写盘？ |
|---|---|---|---|---|
| `force-real` | 真实LLM | 真实LLM | 真实LLM | 否 |
| `force-real-and-record` | 真实LLM | 真实LLM | 真实LLM | 是（已迁移用例：断言全过后覆盖；未迁移旧用例：跑完即写；默认串行） |
| `mixed-cache-test`（默认） | 回放录制(0 token) | 真实LLM | 真实LLM | **否**（只验行为，不再隐式自愈） |
| `only-cached` | 回放录制(0 token) | skip | skip | 否 |
| `refresh` | 回放录制(0 token) | skip | **回放录制(0 token)** | 已迁移用例：断言全过后只刷新 `prompt_hash`；未迁移旧用例：只回放不写 |

**录制文件**：`test-cases/{caseId}/recorded-responses.json`（**进 git**；`data-test/` 输出目录才 gitignore）

**录制写入条件**：`runCase` 无抛错 **且** 断言全通过时才写入。fail/error 时不保存。

**prompt hash 失效**：当 system prompt 或 tool 定义变化时，已有录制的 hash 会不匹配，视为无录制。

### CLI 测试命令

```bash
cd packages/backend

# 列出所有测试用例及运行状态（含录制状态）
node --import tsx src/test-cases/_runner/cli.ts list

# 运行指定用例（mock 模式）
node --import tsx src/test-cases/_runner/cli.ts run 02-create-fraction-node --mode mock

# 运行指定用例（真实 LLM 模式，默认 mixed-cache-test）
node --import tsx src/test-cases/_runner/cli.ts run 02-create-fraction-node --mode real

# 运行指定用例并录制
node --import tsx src/test-cases/_runner/cli.ts record 02-create-fraction-node

# 查看用例运行结果
node --import tsx src/test-cases/_runner/cli.ts show 02-create-fraction-node

# 启动服务器并在浏览器中查看用例数据
node --import tsx src/test-cases/_runner/cli.ts view 02-create-fraction-node
```

### 真实 LLM 配置

真实 LLM 测试需要 API Key 配置，二选一：

**方式一：test-config.json（推荐）**

```bash
cd packages/backend/src/test-cases
cp test-config.example.json test-config.json
# 编辑 test-config.json，填入真实 LLM 配置
```

**方式二：环境变量**

在 `.env` 或环境中设置：

```bash
LLM_API_KEY=sk-xxx
LLM_BASE_URL=https://api.deepseek.com
LLM_MODEL=deepseek-v4-flash
LLM_PROVIDER=deepseek
LLM_PROTOCOL=openai
```

### 查看测试数据

启动后端和前端后，打开浏览器访问：

```
http://localhost:5173/?page=test
```

测试页面功能：
- 左侧：用例列表 + mock/real 运行按钮
- 右上：SSE 事件时间线 + 工具调用卡片 + AI 回复文本
- 右下：知识地图（自动加载测试用例数据）

---

## 数据存储

**不用数据库**，所有数据以文件形式存储在 `packages/backend/data/{user_id}/` 下：

```
data/default/              # MVP单用户
  config.json              # 用户配置（LLM设置、内容生成模式等）
  map.json                 # 顶层知识树
  nodes/{nodeId}/          # 各知识节点详情
    node.json              # 结构字段（id/label/parent/status/children/level/tags/relations/type）
    mastery.json           # 掌握度字段（mastery/first_learn/last_review/grade/last_topic）
    {nodeId}.html          # AI生成的学习页面（Page=Node模型）
    quiz-evaluation.json   # 测验评估结果（quiz/exercise类型节点）
    viz/                   # 可视化文件目录
  chat-history.json        # 对话历史（多会话）
  actions.jsonl            # 学习记录流
  nodes/_trash.json        # 回收站
  nodes/_inbox.json        # 收件箱
  nodes/_orphan.json       # 孤立节点
  wrongbook.json           # 错题本（聚合）
```

设计理由：MVP阶段追求简单，文件即数据，用户间完全隔离。架构预留数据库迁移空间。数据格式版本化（V1→V2→V3），启动时自动迁移。

初始知识框架为中国小学5学科：数学(math)、语文(chinese)、英语(english)、科学(science)、通识(general)。

## API设计

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/health` | 健康检查 |
| **知识地图** | | |
| GET | `/api/map/{userId}` | 获取完整知识地图 |
| POST | `/api/map/{userId}/nodes` | 创建节点 |
| PUT | `/api/map/{userId}/nodes/{nodeId}` | 更新节点 |
| POST | `/api/map/{userId}/nodes/batch-delete` | 批量删除节点 |
| **AI对话** | | |
| POST | `/api/chat/{userId}` | 发送消息，SSE流式返回 |
| GET | `/api/chat/{userId}/history` | 获取对话历史 |
| GET | `/api/chat/{userId}/sessions` | 获取会话列表 |
| POST | `/api/chat/{userId}/sessions` | 创建新会话 |
| PUT | `/api/chat/{userId}/sessions/{sessionId}/activate` | 激活会话 |
| POST | `/api/chat/{userId}/sessions/{sessionId}/archive` | 归档会话 |
| DELETE | `/api/chat/{userId}/sessions/{sessionId}` | 删除会话 |
| PUT | `/api/chat/{userId}/sessions/{sessionId}/title` | 更新会话标题 |
| GET | `/api/chat/{userId}/guidance` | 获取引导词 |
| **用户配置** | | |
| GET | `/api/config/{userId}` | 获取用户配置 |
| PUT | `/api/config/{userId}` | 更新用户配置 |
| GET | `/api/config/{userId}/llms` | 获取LLM配置列表 |
| POST | `/api/config/{userId}/llms` | 添加LLM配置 |
| PUT | `/api/config/{userId}/llms/{name}` | 更新指定LLM配置 |
| DELETE | `/api/config/{userId}/llms/{name}` | 删除LLM配置 |
| PUT | `/api/config/{userId}/active-llm` | 切换活跃LLM |
| PUT | `/api/config/{userId}/content-gen` | 更新内容生成模式 |
| **页面** | | |
| GET | `/api/pages/{userId}/{nodeId}/{fileName}` | 提供节点HTML页面 |
| GET | `/api/pages/{userId}/{nodeId}/viz/{fileName}` | 提供viz可视化文件 |
| **测验** | | |
| POST | `/api/quiz/{userId}/record` | 记录测验结果 |
| GET | `/api/quiz/{userId}/{nodeId}/evaluation` | 获取测验评估 |
| **错题本** | | |
| GET | `/api/wrongbook/{userId}/{nodeId}` | 获取节点错题 |
| GET | `/api/wrongbook/{userId}/knowledge/{knowledgeNodeId}` | 获取知识点错题 |
| **知识分享** | | |
| GET | `/api/share/{userId}/export/{nodeId}` | 导出知识子树 |
| GET | `/api/share/{userId}/export-full` | 导出完整知识树 |
| POST | `/api/share/{userId}/preview` | 预览导入子树 |
| **版本历史** | | |
| GET | `/api/history/{userId}/commits` | 获取git提交历史 |
| POST | `/api/history/{userId}/revert-to` | 回滚到指定版本 |
| GET | `/api/history/{userId}/preview/{commitHash}` | 预览版本差异 |
| GET | `/api/history/{userId}/file/{commitHash}/*` | 获取历史文件 |
| **认证** | | |
| POST | `/api/auth/login` | 登录 |
| POST | `/api/auth/logout` | 登出 |
| GET | `/api/auth/status` | 登录状态 |
| **回放（调试）** | | |
| GET | `/api/replay/{userId}/steps` | 获取回放步骤（需ENABLE_REPLAY_API） |

前端通过Vite dev server的proxy转发请求到后端。Electron桌面端通过IPC通信。

## 关键文件索引

### 后端

| 文件 | 作用 |
|------|------|
| `packages/backend/src/index.ts` | Fastify入口，注册路由和CORS |
| `packages/backend/src/config.ts` | 全局配置（dotenv读取环境变量） |
| `packages/backend/src/routes/chat.ts` | AI对话API，SSE流式返回，多会话管理 |
| `packages/backend/src/routes/map.ts` | 知识地图API，节点CRUD |
| `packages/backend/src/routes/config.ts` | 用户配置API，LLM配置管理 |
| `packages/backend/src/routes/pages.ts` | 页面/viz文件静态服务 |
| `packages/backend/src/routes/share.ts` | 知识子树导出/预览/导入 |
| `packages/backend/src/routes/quiz.ts` | 测验评估API |
| `packages/backend/src/routes/wrongbook.ts` | 错题本API |
| `packages/backend/src/routes/history-routes.ts` | 版本历史/回滚API |
| `packages/backend/src/routes/auth-routes.ts` | 认证API（登录/登出） |
| `packages/backend/src/routes/replay-routes.ts` | 回放API（需ENABLE_REPLAY_API） |
| `packages/backend/src/agents/agent-flow.ts` | Agent核心流程：streamText多轮循环，SSE事件发射 |
| `packages/backend/src/agents/tools.ts` | 16个Agent Tools定义与实现 |
| `packages/backend/src/agents/guard.ts` | Guard分层：LoopBreaker + 确定性校验 + 教育策略 |
| `packages/backend/src/agents/context.ts` | AgentContext构建与刷新 |
| `packages/backend/src/agents/wrapTool.ts` | Tool包装：guard + loopBreaker + SSE事件 |
| `packages/backend/src/agents/quiz-evaluate.ts` | 测验评估：LLM判分 + 错因诊断 |
| `packages/backend/src/agents/quiz-extract.ts` | 测验题目提取 |
| `packages/backend/src/agents/mock-llm.ts` | Mock LLM实现（支持multiRound） |
| `packages/backend/src/services/map-service.ts` | 知识地图CRUD（fs-extra读写JSON） |
| `packages/backend/src/services/chat-service.ts` | 对话服务，多会话管理+streamText调用 |
| `packages/backend/src/services/config-service.ts` | 用户配置服务，合并用户配置和环境变量 |
| `packages/backend/src/services/share-service.ts` | 知识子树导出/导入 |
| `packages/backend/src/services/auth-service.ts` | Cookie-based认证 |
| `packages/backend/src/services/llm.ts` | LLM抽象层，createModel支持openai/anthropic两种协议 |
| `packages/backend/src/services/git-state-service.ts` | 用户目录git版本管理 |
| `packages/backend/src/services/data-migrators.ts` | 数据格式版本迁移（V1→V2→V3） |
| `packages/backend/src/services/replay-log-service.ts` | 回放/调试步骤日志 |
| `packages/backend/src/services/logger.ts` | 结构化日志（logWarn/logError） |
| `packages/backend/src/test-cases/_runner/` | 测试框架：run-case.ts + matchers.ts + cli.ts |

### 前端

| 文件 | 作用 |
|------|------|
| `packages/frontend/src/App.tsx` | 根组件，ErrorBoundary + Layout |
| `packages/frontend/src/components/Layout/Layout.tsx` | 主布局：桌面端三栏 / 移动端纵向，DeviceContext驱动切换 |
| `packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx` | d3.js知识地图渲染 |
| `packages/frontend/src/components/ChatPanel/ChatPanel.tsx` | AI对话面板，SSE流式接收，Markdown + LaTeX渲染 |
| `packages/frontend/src/components/PageViewer/PageViewer.tsx` | HTML学习页面查看器 |
| `packages/frontend/src/components/TabBar/TabBar.tsx` | 浏览器式标签栏（桌面/移动端共用） |
| `packages/frontend/src/components/LeftSidebar/LeftSidebar.tsx` | 桌面端侧边栏（设置/历史/导入/编辑） |
| `packages/frontend/src/components/MobileHeader/MobileHeader.tsx` | 移动端顶栏 |
| `packages/frontend/src/components/MobileBottomNav/MobileBottomNav.tsx` | 移动端底部导航 |
| `packages/frontend/src/components/NodeSearch/NodeSearch.tsx` | 节点搜索（自动补全 + 聚焦定位） |
| `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx` | 用户LLM配置面板 |
| `packages/frontend/src/components/SessionList/SessionList.tsx` | 会话管理列表 |
| `packages/frontend/src/components/HistoryPanel/HistoryPanel.tsx` | 版本历史面板 |
| `packages/frontend/src/components/ImportModal/ImportModal.tsx` | 知识子树导入弹窗 |
| `packages/frontend/src/components/LoginPage/LoginPage.tsx` | 登录页 |
| `packages/frontend/src/components/ToolResultCard/ToolResultCard.tsx` | Tool调用结果卡片 |
| `packages/frontend/src/services/api.ts` | API调用封装 |
| `packages/frontend/src/services/transport.ts` | 传输层抽象（HTTP / IPC） |
| `packages/frontend/src/services/http-transport.ts` | HTTP传输实现（浏览器模式） |
| `packages/frontend/src/services/ipc-transport.ts` | IPC传输实现（Electron桌面模式） |
| `packages/frontend/src/contexts/DeviceContext.tsx` | 设备检测（桌面/移动端） |
| `packages/frontend/src/contexts/DeploymentModeContext.tsx` | 部署模式（Web / Electron） |

### 共享

| 文件 | 作用 |
|------|------|
| `packages/shared/src/schemas/map.ts` | KnowledgeNode + MapRoot + NodeStatus + NodeType Schema |
| `packages/shared/src/schemas/chat.ts` | ChatMessage + Intent + ChatRequest Schema |
| `packages/shared/src/schemas/config.ts` | LLMConfig + ContentGenConfig + UserConfig Schema |
| `packages/shared/src/schemas/quiz-evaluation.ts` | 测验评估结果 + 错因诊断 Schema |
| `packages/shared/src/schemas/wrongbook.ts` | 错题记录 + 错题本 Schema |
| `packages/shared/src/schemas/share.ts` | ShareManifest + ImportPreview Schema |
| `packages/shared/src/schemas/replay.ts` | 回放步骤 Schema |
| `packages/shared/src/schemas/version-history.ts` | 版本历史 Schema |

### 文档

| 文件 | 作用 |
|------|------|
| `docs/产品构想文档.md` | 产品WHAT：做什么、不做什么 |
| `docs/详细设计文档.md` | 技术HOW：数据模型、API、交互设计 |
| `docs/实现计划.md` | 进度WHEN：阶段划分和完成状态 |
| `docs/核心agent设计/` | Agent架构设计（总览、上下文、输出Schema、工具、流程、前端、护栏、可观测性、测试、实现计划） |
| `docs/UI功能设计/` | 考试功能、HTML页面生成、UI状态持久化 |
| `docs/内容设计/` | ShareManifest格式、考试系统、动画/示意图、引导词系统 |
| `docs/安全设计/` | 文件操作安全、iframe安全、已知安全问题 |
| `docs/跨平台设计/` | 双模式部署设计（Electron IPC / HTTP Fastify） |
| `docs/数据schema设计/` | 数据模型与Schema、格式兼容升级、介绍页架构 |
| `docs/DFX设计/` | Cached LLM测试、可回放测试性设计 |
| `docs/架构/` | 多端访问（Relay Server架构） |

## 当前进度

**MVP阶段1-8已完成。Agent架构已重构为Tool Calling多轮循环。V3数据格式已上线。**

| 阶段 | 状态 | 说明 |
|------|------|------|
| 1. 项目脚手架 | ✅ 完成 | Monorepo + Fastify + React + Vite |
| 2. 知识地图数据层 | ✅ 完成 | Zod Schema + map-service + d3.js渲染 |
| 3. AI对话 | ✅ 完成 | Vercel AI SDK + streamText + SSE + Markdown渲染 |
| 4. 对话-地图更新 | ✅ 完成 | Tool Calling多轮循环 + 16个Agent Tools |
| 5. 集成测试与完善 | ✅ 完成 | 用户LLM配置 / 配置API / 设置面板 / E2E测试 / 录制回放测试框架 / 会话管理 |
| 6. 介绍页生成 | ✅ 完成 | 三步法：plan_intro_page → generate_viz → create_intro_page |
| 7. 知识分享 | ✅ 完成 | 子树导出/预览/导入（share-service + ImportModal） |
| 8. 版本管理 | ✅ 完成 | git-state-service + simple-git 自动 commit + 版本历史面板 |
| 9. 测验系统 | ✅ 完成 | 两步提交（checkAnswers + evaluateAnswers）+ LLM评估 + 错因诊断 + 错题本聚合 |
| 10. 双端适配 | ✅ 完成 | 桌面端三栏布局 / 移动端纵向布局（DeviceContext驱动） |
| 11. 桌面端打包 | ✅ 完成 | Electron + IPC传输层 + NSIS安装包 |
| 12. 数据迁移 | ✅ 完成 | 版本化Schema（V1→V2→V3）+ 自动迁移器 |
| 13. 认证 | ✅ 完成 | 可选Cookie-based登录（AUTH_USERNAME/AUTH_PASSWORD） |
| 14. 节点搜索 | ✅ 完成 | 自动补全搜索 + 聚焦定位节点 |

## 设计约束和决策

- **不用数据库**：坚持文件存储，架构预留迁移空间。数据格式版本化（CURRENT_DATA_VERSION=3），启动时自动迁移
- **单语言全栈**：TypeScript前后端统一，共享Schema减少联调错误
- **Vercel AI SDK v6**：统一接口调多家LLM，通过OpenAI兼容接口支持DeepSeek等国内模型
- **LLM配置双层**：用户可自带API Key，也可用系统默认配置
- **知识地图动态生成**：初始只有5个学科节点，具体知识由AI根据对话动态扩展
- **双部署模式**：Transport抽象层隔离HTTP（Fastify）和IPC（Electron），共享业务逻辑不依赖传输层
- **双端UI**：桌面端三栏 / 移动端纵向，由DeviceContext的JS条件渲染切换，不是CSS响应式
- **推理模型适配**：maxOutputTokens下限4096，简单任务禁用思考（`experimental_thinking: {type: "disabled"}`）
- **测试体系**：mock测试确定性断言 + 真实LLM录制回放 + Playwright E2E，三层覆盖
