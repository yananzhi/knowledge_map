# ProfilePanel UI — 正交场景设计

> 2026-08-19。任务：在已有后端 Profile 接线（路由 + reconcile 触发 + AgentContext 注入，均已完成并通过 1707 用例）
> 之上，实现**最小 UI**：侧边栏按键 → 点击展开 ProfilePanel，显示学习画像（L2 深度，含知识点掌握度）。
>
> 用户确认：
> - 入口：桌面 LeftSidebar 按键 + 移动端 MoreActionSheet 项（点击打开面板，思路同 settings/history 的 overlay 模式）。
> - 显示深度：**L2**（student 字段 + 学科统计 + 主题/概念掌握度标记）。
> - 展示形式：类似现有 SettingsPanel/HistoryPanel 的左侧滑入面板（`{open && ...}` + transform），复刻该模式。
> - 数据源：`apiGetProfile(getUserId(), { depth: 2 })`（backend 路由已有，U7-U12 已测）。

## 1. 正交维度

### P. 面板（展示层）
| 维度 | 变体 |
|---|---|
| P1 面板行为 | open 时拉数据（open-gated fetch，复刻 SettingsPanel buildInfo 模式）；close 卸载不要求 |
| P2 数据形状 | depth2：`{ student, subjects[name, stats, knowledge_tree(概念树)] }` |
| P3 渲染内容 | student 字段（学段/年级/偏好难度）+ 学科统计（节点/掌握/薄弱/测验数）+ 概念树 mastery 徽标 |
| P4 空/失败态 | 无 profile → 空状态文案；请求失败 → 错误态文案（不抛未捕获） |
| P5 双布局 | 桌面左侧滑入(width 380) / 移动底部抽屉(100%)，复刻 SettingsPanel 容器 |

### E. 入口
| 维度 | 变体 |
|---|---|
| E1 桌面入口 | LeftSidebar 新按钮（history 按钮同构），title=`sidebar.profile` |
| E2 移动入口 | MoreActionSheet actions 数组加一项 `onProfileClick` |
| E3 共享挂载 | SharedOverlays 统一渲染 `<ProfilePanel open onClose/>`（两端共用） |

### D. 数据层
| 维度 | 变体 |
|---|---|
| D1 调用 | `apiGetProfile(getUserId(), { depth: 2 })`，transport 参数注入（测试友好） |
| D2 取消 | open 关闭/再次关闭时，in-flight 结果丢弃（`cancelled` 守卫，复刻 SettingsPanel） |

### I. 本地化
| 维度 | 变体 |
|---|---|
| I1 文案 | `sidebar.profile` 按钮标签 + `profile.*` 面板文案，三语言（zh-CN/zh-TW/en-US）同步 |

## 2. 维度组合 → 最小覆盖集（Vitest，mock api 模块）

| 用例 | 维度 | 断言要点 |
|---|---|---|
| V1 open 拉取并渲染 student+学科统计 | P1+P2+D1 | open→apiGetProfile(depth 2) 被调；student.level/学科 stats 出现 |
| V2 概念树 mastery 徽标 | P2+P3 | mastered/weak 叶子带徽标文案（掌握/薄弱） |
| V3 失败态 | P4 | fetch reject → 错误文案出现，组件不崩 |
| V4 空 profile 态 | P4 | subjects=[] → 空状态文案 |
| V5 关闭即丢弃 in-flight | D2 | close 后 resolve → 不 setState（hook 不崩） |
| V6 桌面按钮点击 → onProfileClick | E1 | LeftSidebar 渲染 profile 按钮，点击触发回调 |
| V7 移动 actions 含 profile | E2 | MoreActionSheet 渲染「画像」action |
| V8 面板挂载在 SharedOverlays | E3 | SharedOverlays 渲染 ProfilePanel（mock 组件） |

> 注：V1-V5 导至新建 `ProfilePanel.test.tsx`；V6 在 `LeftSidebar.test.tsx` 追加；V7 在 `MobileBottomNav.test.tsx` 追加；V8 在 SharedOverlays 测试或快照级断言（若无现成测试文件则建最小骨架）。

## 3. 高风险边界（隔离 review 重点）

- **双模式**：SharedOverlays 是两端共用层，改动同时影响 desktop + server 部署；ProfilePanel 自身只消费前端 api（transport 抽象后无模式分支）。
- **i18n**：新增 key 必须三语言都加，否则 en-US/zh-TW 显示 key 原文。
- **cancelled 守卫**：open=false 后 resolve 不得 setState（避免 React 警告）。
- **不引入新依赖**：纯 React + 现有 transport + shared schema 类型；不做 HTML 渲染（非页面，是数据面板，不需要 renderMath / ReactMarkdown）。
- **不触碰 backend**：后端已完整接线并测绿，本次纯前端展示。

## 4. 验证

- 定向：`node scripts/test.mjs frontend`（含新 ProfilePanel/LeftSidebar/MobileBottomNav 用例）
- 全量：`node scripts/test.mjs smoke`（frontend 套件已在其中）
- 编译：`npm run build -w @knowledge-world/frontend`

## 5. 隔离 review 决议与修复（2026-08-19）

| 项 | 问题 | 修复 |
|---|---|---|
| FAIL V5 测试空转 | mock 中 `resolvePromise` 分支是死代码（无条件 arm），V5「cancelled 守卫」永远测不到——守卫删除也能过 | 引入 `nextPending` 标志 arm pending promise；V5 改为：open→断言 loading+promise 已挂→rerender close→resolve→断言未写入；新增对照组「面板保持打开时 in-flight 正常写入」 |
| FAIL level 文案错配 | level 字段缺失时用 `profile.unknown`（"未掌握"）——mastery 域词汇误用于学段域（zh 显示「学段: 未掌握」荒谬） | 新增专用 key `profile.notSet`（未设置/Not set/未設定）用于 level 回退 |
| WARN mastery 文案 | mastery="unknown"（未评估）复用 "未掌握" 过度陈述失败 | 新增 `profile.unassessed`（未评估/Unassessed/未評估）作为 mastery 徽标 default |
| WARN 非空断言 | `profile.subjects!.map` 可避免 | 改 `(profile.subjects ?? []).map(...)` |
| WARN 测试卫生 | V1/V2 有 not-wrapped-in-act 警告 | 已核验：仅测试环境时序噪声，无未处理 rejection；跨用例可变 mock 状态经 beforeEach 重置，无泄漏 |

### 复核（review PASS）
- fetch + cancelled 守卫逻辑正确，无 setState-after-unmount / 陈旧闭包。
- 空态逻辑 `!profile || subjects.length===0` 对 depth2（恒为数组）正确。
- i18n 三语言 key 全齐；`profile.level.${v}`/`difficulty.${v}` 动态 key 的 defaultValue 回退符合约定（枚举 Zod 固定，全部已翻译）。
- 无 require()/any/中文引号违规；双入口（桌面按钮 + 移动 MoreSheet）均可达；SharedOverlays 两端共用挂载。
- API 层 `apiGetProfile(getUserId(), {depth:2})` 签名/返回类型匹配。

## 6. 验证证据（2026-08-19）

| 步骤 | 范围 | 结果 |
|---|---|---|
| 定向 | ProfilePanel / LeftSidebar / MobileBottomNav / Layout.mobile | 82 用例绿 |
| 全量前端 | `npx vitest run` | 54 文件 / 675 用例 pass，2 skipped |
| 编译 | shared→backend→frontend tsc+vite | 全绿 |
| smoke | `node scripts/test.mjs smoke` | 全绿（shared+backend+frontend+electron+audit） |
| e2e | `node scripts/test.mjs e2e` | **失败为既有环境问题，非本次变更引入**：登录页拦截（server 模式 useAuth unauthenticated）。验证方式：stash 掉全部本次改动 → 干净 checkout 上跑 tab-bar-centering 同样超时（页面停在 LoginPage）→ 确认与 ProfilePanel 无关。影响因素：dev data 目录 auth 配置 + 仅 electron-navigate-back 注入 desktop mode。本次功能在已认证 Layout 内部，不触登录路径；留给既有 e2e 环境问题处理 |