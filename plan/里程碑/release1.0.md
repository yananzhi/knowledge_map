# Release 1.0 发布清单

## 发布前要做的

### 数据升级 -- done 
现在有一个代码修改了节点的提示词，但是这个修改了代码结构，而我们的发布代码里面是包含着 Example 的，所以说我需要更新一下。
大概步骤就是：我清空数据目录，让 server 起来自动拷贝旧的数据，然后通过自然升级然后再让AI Agent把这些数据重新拷贝回去


### Electron 的两个版本验证，一个是 Windows，一个是 Mac


### 最后验证完了以后，去更新说明书里面需要截图的文档




## Release 1.0.0 不包含的项目

> 以下项目原计划在 1.0 中完成，但因时间或优先级原因决定不纳入 Release 1.0.0，推迟到后续版本。

| # | 任务 | 推迟原因 |
|---|---|---|
| 3 | 崩溃收集 / 错误上报 | 不想搞了，后续版本再考虑 |
| 6 | 数据备份 / 恢复机制 | 推迟到后续版本 |
| 13 | 数据迁移提示 | 不想做了，后续版本再考虑 |
| 15 | 审核子 Agent 验证 | 推迟到后续版本 |
| 16 | 右键菜单标识节点已掌握 | 以后再做，不包含在 1.0.0 |
| 22 | 系统托盘（关闭窗口留在托盘后台） | 还没做，先不做 |
| 23 | 键盘快捷键 | 搜索已实现（Ctrl+K），其余不做 |
| 25 | 多语言 i18n 基础架构 | 没做，推迟到后续版本 |
| 26 | CHANGELOG | 不做了，后续版本再考虑 |

---

## P0 — 阻塞发布，不做就不能发

### 1. Electron 双平台验证 ✅
- Electron 模式分为 Windows 和 Mac，两个都需要实验验证
- Electron 模式需要验证的功能清单：
  1. 搜索
  2. 创建知识节点
  3. 考试
  4. 历史版本管理
  5. 服务器模式
  6. ...

### 2. 自动更新（auto-update） ✅
- 桌面应用不自动更新 = 用户永远停在旧版
- Electron 生态用 `electron-updater` 是标配
- 1.0 必须有，否则后续 bug 修了用户也收不到

### 3. 崩溃收集 / 错误上报 ⏭️ 不包含在 1.0.0
- 用户遇到崩溃闪退，你完全不知道
- 至少集成 Sentry（免费额度够用）或自建最小上报
- 目前只有 `console-message` 转发到终端，没有 `uncaughtException` / `unhandledRejection` 全局兜底，没有 crashReporter

### 4. 安装包（NSIS / dmg） ✅
- 现在只输出 `zip`，用户得自己解压找 exe
- 1.0 必须有正式安装包：Windows NSIS installer、Mac dmg
- `electron-builder.yml` 中 NSIS 配置目前被注释掉了，mac 配置完全没有

### 5. LICENSE 文件 ✅
- 没有开源协议 = 别人不知道能不能用、怎么用
- 即使是闭源也需要明确声明
- 项目根目录没有 LICENSE 文件

### 6. 数据备份 / 恢复机制 ⏭️ 不包含在 1.0.0
- 用户数据全在本地文件系统，硬盘坏了 / 误删 = 全没了
- 至少提供手动备份按钮和恢复入口
- 目前没有任何 backup service

### 7. 全局异常兜底 ✅
- Electron main process 的 `uncaughtException` / `unhandledRejection` 不处理 = 进程静默崩溃
- `main.ts` 只有 `window-all-closed`，没有进程级异常拦截

### 8. 工程化：代码混淆 ✅
- Electron 模式必须支持代码混淆，不能被反编译出来代码
- 目前 `asar: false`，源码完全暴露

### 9. 工程化：日志清理 ✅
- 扫描所有日志，不适合产品化的日志需要清理
- 确保不泄露 API Key、内部路径等敏感信息

### 10. 工程化：版本号 & 分支策略 ✅
- 版本号定为 1.0.0
- 对应 Git 分支、tag：Release 1.0.0
- 后续大的功能不会在 Release 1.0.0 合入，只有 bug 修复回合
- 此原则要写到 CLAUDE.md 里面

## P1 — 严重影响用户体验

### 11. 首次使用引导（Onboarding） ✅
- 新用户打开后不知道要配 LLM、不知道怎么开始
- 至少一个 3 步引导或 welcome 弹窗

### 12. LLM 配置失败时的友好提示 ✅
- 用户填错 API Key / base_url，不能后台静默失败
- 必须在前端给出可操作的错误信息

### 13. 数据迁移提示 ⏭️ 不包含在 1.0.0
- 用户从旧版升到 1.0，数据格式变了（CURRENT_DATA_VERSION）
- 需要主动告知用户"正在迁移数据"，而不是静默升级
- 目前有 data-migrators，但没有前端迁移提示 UI

### 14. 反馈入口 ✅
- 最重要的功能之一
- 最好是放在网页版，不要单独放在 Electron 模式里面

### 15. 审核子 Agent 验证 ⏭️ 不包含在 1.0.0
- 目前还没有验证过审核子 Agent（review-animation-agent）的完整流程
- 需要端到端验证

### 16. 右键菜单标识节点已掌握 ⏭️ 不包含在 1.0.0
- 右键菜单增加"已掌握"标记入口

### 17. 复习错题 ⏭️ 推迟到 1.1
- 错题本（WrongBook）已有数据层，需要完善复习交互流程
- **推迟原因**：交互流程复杂，1.0 时间不够

### 18. 内建说明书 ✅
- 内建说明书需要好好规划：
  1. 通过 AI 可以理解内建说明书 — 建议通过一个 tools 注册单独的子 Agent 来搞定
  2. 内建说明的内容：如何配置 LLM
  3. 说明书可以说：Mac 上用豆包语音输入法，Windows 上用智千问语音输入法，识别度已非常高
  4. 内建几个测试样例 — 历史聊天记录教会用户如何创建节点、创建学习页面、创建考试、评估考试结果
- **建议拆两期**：
  - **1.0**：静态说明书页面（配置 LLM 指南 + 操作说明），不需要 AI 理解
  - **1.1**：AI 可查询的子 Agent + 内建聊天样例

### 19. 导入导出改 zip ✅
- 把导入导出的文件换成 zip，里面包含数据的原始结构
- 为什么：将来作为笔记软件要支持插入图片，单用 json 太大限制了内容格式
- ~~原推迟原因：改动范围大，需要重新设计 ShareManifest 格式~~ **已完成**

## P2 — 完善度，1.0 最好有

### 20. 应用图标 ✅
- `electron-builder.yml` 中 icon 被注释掉了
- 1.0 需要正式 icon（.ico / .icns）

### 21. 窗口标题优化 ✅
- 窗口标题是 "KnowledgeWorld"，可以加上当前学习节点名

### 22. 系统托盘（Tray） ⏭️ 不包含在 1.0.0
- 关闭窗口后留在托盘，后台继续运行，学习软件常见需求

### 23. 键盘快捷键 ⏭️ 部分完成（搜索 Ctrl+K 已实现，其余不包含在 1.0.0）
- 搜索（Ctrl+K）、新建对话等常见操作快捷键

### 24. 隐私政策 / 数据说明 ✅
- 用户数据存本地，LLM 调用发到第三方 — 需要明确告知用户

### 25. 多语言 i18n 基础架构 ⏭️ 不包含在 1.0.0
- 至少搭好 i18n 框架，1.0 可以只出中文，但架构要预留

### 26. CHANGELOG ⏭️ 不包含在 1.0.0
- 发布 1.0 应该有一个 CHANGELOG.md 记录功能清单

## 执行图

```
                        ┌─────────────────────────────┐
                        │  Phase 1: 基础准备           │
                        │  (全部并行，互不依赖)        │
                        └──────────┬──────────────────┘
                                   │
              ┌────────────────────┼────────────────────┐
              │                    │                    │
              ▼                    ▼                    ▼
      ┌───────────────┐  ┌───────────────┐  ┌───────────────┐
      │ #5 LICENSE     │  │ #10 版本号 &   │  │ #7 全局异常   │
      │ (半天)         │  │ 分支策略       │  │ 兜底          │
      │               │  │ (半天)         │  │ (1天)         │
      └───────┬───────┘  └───────┬───────┘  └───────┬───────┘
              │                  │                  │
              │          ┌───────┴───────┐          │
              │          ▼               ▼          │
      ┌───────────────┐ ┌──────────────┐ │  ┌───────────────┐
      │ #9 日志清理   │ │ #8 代码混淆  │ │  │ #20 应用图标  │
      │ (1天)         │ │ (2天)        │ │  │ (1天)         │
      └───────┬───────┘ └──────┬───────┘ │  └───────┬───────┘
              │                │         │          │
              │                │         │          │
              └────────────────┼─────────┼──────────┘
                               │         │
                               ▼         ▼
                   ┌───────────────────────────────┐
                   │  Phase 2: 核心功能开发         │
                   │  (全部并行，互不依赖)          │
                   └───────────┬───────────────────┘
                               │
       ┌───────────┬───────────┼───────────┬────────────┐
       │           │           │           │            │
       ▼           ▼           ▼           ▼            ▼
┌────────────┐ ┌────────────┐ ┌────────────┐ ┌────────────┐ ┌────────────┐
│ #3 崩溃收集│ │ #6 数据    │ │ #12 LLM    │ │ #13 数据    │ │ #14 反馈   │
│ (←#7)      │ │ 备份/恢复  │ │ 错误提示   │ │ 迁移提示    │ │ 入口       │
│ (1天)      │ │ (2天)      │ │ (1天)      │ │ (1天)       │ │ (1天)      │
└─────┬──────┘ └─────┬──────┘ └─────┬──────┘ └─────┬──────┘ └─────┬──────┘
      │              │              │              │              │
      │       ┌──────┴──────┐ ┌────┴────┐ ┌──────┴──────┐       │
      │       ▼             ▼ ▼         ▼ ▼             ▼       │
┌────────────┐ ┌────────────┐ ┌────────────┐ ┌────────────┐ ┌────────────┐
│ #16 右键   │ │ #17 复习   │ │ #19 导入   │ │ #22 系统   │ │ #23 键盘   │
│ 已掌握     │ │ 错题       │ │ 导出zip    │ │ 托盘       │ │ 快捷键     │
│ (1天)      │ │ (2天)      │ │ (2天)      │ │ (1天)      │ │ (1天)      │
└─────┬──────┘ └─────┬──────┘ └─────┬──────┘ └─────┬──────┘ └─────┬──────┘
      │              │              │              │              │
      │        ┌─────┴─────┐  ┌────┴─────┐       │              │
      │        ▼           ▼  ▼         ▼        │              │
┌────────────┐ ┌────────────┐ ┌────────────┐                     │
│ #25 i18n   │ │ #21 窗口   │ │ #24 隐私   │                     │
│ 基础架构   │ │ 标题优化   │ │ 政策       │                     │
│ (1天)      │ │ (半天)     │ │ (半天)     │                     │
└─────┬──────┘ └─────┬──────┘ └─────┬──────┘                     │
      │              │              │              │              │
      └──────────────┴──────────────┴──────────────┴──────────────┘
                               │
                               ▼
                   ┌───────────────────────────────┐
                   │  Phase 3: 打包 & 集成          │
                   │  (部分串行，部分并行)           │
                   └───────────┬───────────────────┘
                               │
          ┌────────────────────┼────────────────────┐
          │                    │                    │
          ▼                    ▼                    ▼
  ┌───────────────┐  ┌───────────────┐  ┌───────────────┐
  │ #4 安装包     │  │ #15 审核子    │  │ #11 首次使用  │
  │ (←#8代码混淆, │  │ Agent验证     │  │ 引导         │
  │  ←#20图标)   │  │ (2天)         │  │ (1天)        │
  │ (2天)        │  │               │  │              │
  └───────┬───────┘  └───────┬───────┘  └───────┬───────┘
          │                  │                    │
          ▼                  │                    │
  ┌───────────────┐         │                    │
  │ #2 自动更新   │         │            ┌───────┴───────┐
  │ (←#4安装包)  │         │            │               │
  │ (2天)        │         │            ▼               │
  └───────┬───────┘         │    ┌───────────────┐      │
          │                 │    │ #18 说明书    │      │
          │                 │    │ (静态部分)    │      │
          │                 │    │ (2天)         │      │
          │                 │    └───────┬───────┘      │
          │                 │            │               │
          └─────────────────┴────────────┴───────────────┘
                               │
                               ▼
                   ┌───────────────────────────────┐
                   │  Phase 4: 验收 (串行)          │
                   └───────────┬───────────────────┘
                               │
                               ▼
                   ┌───────────────────────────────┐
                   │ #1 Electron 双平台验证          │
                   │ (所有功能就绪后做，3-5天)       │
                   └───────────┬───────────────────┘
                               │
                               ▼
                   ┌───────────────────────────────┐
                   │ #26 CHANGELOG                  │
                   │ (验收通过后写，半天)            │
                   └───────────┬───────────────────┘
                               │
                               ▼
                   ┌───────────────────────────────┐
                   │ 🎉 Release 1.0.0 打 Tag 发布   │
                   └───────────────────────────────┘
```

## 依赖关系说明

| 串行依赖 | 原因 |
|---|---|
| #3 崩溃收集 ← #7 全局异常兜底 | 异常兜底是崩溃收集的前置，先有拦截点才能上报 |
| #4 安装包 ← #8 代码混淆 + #20 图标 | 打包前必须完成混淆和图标 |
| #2 自动更新 ← #4 安装包 | 自动更新依赖安装包格式和发布配置 |
| #1 双平台验证 ← 全部功能 | 验证在所有功能开发完成后做，避免返工 |
| #26 CHANGELOG ← #1 验证 | 验收通过才能确认最终功能清单 |

## 并行组说明

| 并行组 | 包含项目 | 为什么能并行 |
|---|---|---|
| Phase 1 | #5, #7, #8, #9, #10, #20 | 基础准备，互不依赖 |
| Phase 2 | #3, #6, #12, #13, #14, #15, #16, #17, #19, #21, #22, #23, #24, #25 | 功能开发，互不依赖（#3 依赖 #7 但 #7 在 Phase 1 已完成） |
| Phase 3 | #4→#2 串行链 + #11 + #15 + #18 并行 | 安装包→自动更新有串行依赖，其余集成工作互不依赖 |

---

## 总执行计划

> 以下为按 Phase 顺序的完整执行清单。每个任务标注：执行计划文档、前置条件、改动范围、验证方式。
> #3 崩溃收集、#6 数据备份/恢复、#13 数据迁移提示、#15 审核子Agent验证、#16 右键已掌握、#17 复习错题、#22 系统托盘、#23 键盘快捷键（除搜索外）、#25 i18n、#26 CHANGELOG 不包含在 1.0.0，不在本计划中。

### Phase 1：基础准备

全部并行，互不依赖。其中 #8 依赖"Backend 独立进程"特性先完成。

| # | 任务 | 执行计划 | 前置条件 | 改动范围 | 验证 | 状态 |
|---|---|---|---|---|---|---|
| 5 | LICENSE | [LICENSE-EULA-draft.md](LICENSE-EULA-draft.md) | 无 | 根目录新增 LICENSE 文件 | 文件存在、内容完整 | ✅ 已完成 |
| 7 | 全局异常兜底 | [exec-07-global-exception-handler.md](exec-07-global-exception-handler.md) | 无 | `electron/src/main.ts`、`frontend/src/main.tsx` | 手动 throw → 弹窗提示 | ✅ 已完成 |
| 8 | 代码混淆 | [exec-08-code-obfuscation.md](exec-08-code-obfuscation.md) | Backend 独立进程完成 | `backend/scripts/build-bundle.ts`、`electron-builder.yml` | bundle 后 node 运行正常 | ✅ 已完成 |
| 9 | 日志清理 | [exec-09-log-cleanup.md](exec-09-log-cleanup.md) | 无 | `backend/src/` 日志调用、`electron/src/main.ts` | 搜索无 API Key / 内部路径泄露 | ✅ 已完成 |
| 10 | 版本号 & 分支策略 | [exec-10-version-and-branch.md](exec-10-version-and-branch.md) | 无 | 5 个 `package.json`、`CLAUDE.md` | version 全为 1.0.0 | ✅ 已完成 |
| 20 | 应用图标 | [exec-20-app-icon.md](exec-20-app-icon.md) | 图标 PNG 文件 | `electron/build/icon.png`、`electron-builder.yml` | 打包后图标显示正确 | ✅ 已完成 |

**Phase 1 完成标志**：所有 6 项完成，`npm run build` 通过。

---

### Phase 2：核心功能开发

全部并行，互不依赖（#3 依赖 #7，但 #7 在 Phase 1 已完成）。

| # | 任务 | 执行计划 | 前置条件 | 改动范围 | 验证 | 状态 |
|---|---|---|---|---|---|---|
| 3 | 崩溃收集 | 待写 | #7 完成 | `electron/`、`backend/` 新增 Sentry 集成 | 触发异常 → Sentry 收到上报 | ⏭️ 不包含 |
| 6 | 数据备份/恢复 | 待写 | 无 | `backend/src/services/backup-service.ts`（新增）、`frontend/` 设置面板 | 备份 → 下载 zip → 恢复 → 数据完整 | ⏭️ 不包含 |
| 12 | LLM 错误提示 | 待写 | 无 | `frontend/src/` ChatPanel 错误处理 | 填错 API Key → 前端显示具体错误 | ✅ 已完成 |
| 13 | 数据迁移提示 | 待写 | 无 | `backend/` 迁移流程、`frontend/` 提示 UI | 模拟旧版数据 → 启动 → 显示迁移提示 | ⏭️ 不包含 |
| 14 | 反馈入口 | [exec-14-feedback-entry.md](exec-14-feedback-entry.md) | 无 | `frontend/` LeftSidebar + MobileBottomNav | 点击反馈 → 打开邮件客户端 | ✅ 已完成 |
| 16 | 右键已掌握 | 待写 | 无 | `frontend/` KnowledgeMap 右键菜单 | 右键 → 标记已掌握 → 节点变绿 | ⏭️ 不包含 |
| 21 | 窗口标题优化 | 待写 | 无 | `electron/src/main.ts`、`frontend/` IPC | 选中节点 → 标题更新 | ✅ 已完成 |
| 22 | 系统托盘 | 待写 | 无 | `electron/src/main.ts` 新增 Tray | 关闭窗口 → 托盘图标 → 右键退出 | ⏭️ 不包含 |
| 23 | 键盘快捷键 | 待写 | 无 | `frontend/` keydown 监听、`electron/` menu | Ctrl+K → 搜索打开 | 🔶 部分完成（搜索已实现） |
| 24 | 隐私政策 | [exec-24-privacy-policy.md](exec-24-privacy-policy.md) | 无 | `frontend/` PrivacyPolicy 组件、config.json schema | 首次打开 → 隐私政策确认 | ✅ 已完成 |
| 25 | i18n 基础架构 | 待写 | 无 | `frontend/` 新增 i18n 配置、替换硬编码文本 | 所有 UI 文本走 i18n key | ⏭️ 不包含 |

**Phase 2 完成标志**：所有 11 项完成，`npm run build` + `npm test` 通过。

---

### Phase 3：打包 & 集成

部分串行（#4 → #2），部分并行（#11、#15、#18）。

| # | 任务 | 执行计划 | 前置条件 | 改动范围 | 验证 | 状态 |
|---|---|---|---|---|---|---|
| 4 | 安装包 | 待写 | #8 混淆 + #20 图标 | `electron-builder.yml` NSIS/mac 配置 | Windows .exe 安装、Mac .dmg 安装 | ✅ 已完成 |
| 2 | 自动更新 | 待写 | #4 安装包 | `electron/` 新增 autoUpdater、`electron-builder.yml` publish | 发布新版本 → 自动提示更新 | ✅ 已完成 |
| 11 | 首次使用引导 | 待写 | #24 隐私政策 | `frontend/` Onboarding 组件 | 清空 data → 打开 → 引导流程 | ✅ 已完成 |
| 15 | 审核子 Agent 验证 | 待写 | 无 | `backend/src/test-real/` 新增测试用例 | 真实 LLM 端到端通过 | ⏭️ 不包含 |
| 18 | 内建说明书（静态） | 待写 | 无 | `data-default-backup/` 新增说明书节点 | 首次初始化 → 说明书节点可见 | ✅ 已完成 |

**Phase 3 完成标志**：安装包可正常安装运行，自动更新链路通畅，首次引导流程跑通。

---

### Phase 4：验收（串行）

| # | 任务 | 执行计划 | 前置条件 | 验证 | 状态 |
|---|---|---|---|---|---|
| 1 | Electron 双平台验证 | 待写 | Phase 1-3 全部完成 | Windows + Mac 逐项验证功能清单 | ✅ 已完成 |
| 26 | CHANGELOG | 待写 | #1 验证通过 | CHANGELOG.md 内容完整 | ⏭️ 不包含 |

**Phase 4 完成标志**：双平台验证通过 → 写 CHANGELOG → 打 tag 发布。

---

### 发布

```bash
# 1. 确认所有 package.json version 为 1.0.0
# 2. 确认全量测试通过
cd packages/backend && npm run test:all

# 3. 创建 release 分支
git checkout dev
git checkout -b release/1.0.0

# 4. 打 tag
git tag -a v1.0.0 -m "Release 1.0.0"

# 5. 构建 + 打包
npm run build
cd packages/electron && npm run pack

# 6. 推送
git push origin release/1.0.0
git push origin v1.0.0

# 7. 上传安装包到 GitHub Releases / 分发渠道
```

---

## 已完成任务的验证指南

> 以下为 Phase 1 已实现任务的**手动验证步骤**。每项验证需在 Electron 开发模式下进行（`npm run dev` 或 `npm start`）。

---

### #5 LICENSE

**验证方式**：文件检查

```bash
# 确认 LICENSE 文件存在且内容完整
cat LICENSE | head -5
# 预期输出：KnowledgeWorld 最终用户许可协议（中文 EULA 正文）
```

**预期**：
- 项目根目录存在 `LICENSE` 文件
- 内容为中文最终用户许可协议，包含授权范围、使用限制、数据所有权、免责声明等章节

---

### #7 全局异常兜底

**验证方式**：在 Electron 开发模式下手动触发异常，观察弹窗行为

#### 验证 1：非致命 uncaughtException → 弹窗 + 不退出

1. 启动 Electron 开发模式：`npm run dev`
2. 在 `packages/electron/src/main.ts` 的 `app.whenReady()` 回调内临时加一行：
   ```typescript
   throw new Error("test uncaught exception");
   ```
3. 重启应用
4. **预期**：弹出系统错误弹窗，标题"程序遇到意外错误"，内容包含 `test uncaught exception`
5. **预期**：应用**不退出**，窗口仍然可以操作
6. 验证后删除临时 throw 行

#### 验证 2：非致命 unhandledRejection → 弹窗 + 不退出

1. 在 `app.whenReady()` 回调内临时加一行：
   ```typescript
   Promise.reject("test unhandled rejection");
   ```
2. 重启应用
3. **预期**：弹出系统错误弹窗，标题"程序遇到异步错误"，内容包含 `test unhandled rejection`
4. **预期**：应用**不退出**
5. 验证后删除临时代码

#### 验证 3：致命错误 → 弹窗 + 退出

1. 在 `app.whenReady()` 回调内临时加一行：
   ```typescript
   throw new Error("EACCES: permission denied, data directory");
   ```
2. 重启应用
3. **预期**：弹出系统错误弹窗，标题"致命错误"，内容包含 `EACCES` 和 `data directory`
4. **预期**：应用**自动退出**
5. 验证后删除临时 throw 行

#### 验证 4：Renderer 进程异常转发

1. 在浏览器 DevTools Console 中执行：
   ```javascript
   Promise.reject("test renderer unhandled");
   ```
2. 查看 Electron 主进程终端输出
3. **预期**：终端中出现 `[main] [console-message] level=3 ... [renderer] Unhandled Rejection: test renderer unhandled`
4. **预期**：应用**不退出**，窗口正常

---

### #8 代码混淆

**验证方式**：构建 bundle + Electron 集成测试

#### 验证 1：bundle 构建成功

```bash
cd /home/zaczh/workdir/knowledge_map
npm run build
# 构建流程应包含 build:bundle 步骤

# 确认 bundle 文件生成
ls -lh packages/backend/dist-bundle/backend.js
# 预期：文件存在，大小约 1.5-2.5 MB

# 确认 companion 文件生成
ls packages/backend/dist-bundle/check-unrendered-latex.js
# 预期：文件存在
```

#### 验证 2：bundle 不可直接阅读

```bash
head -20 packages/backend/dist-bundle/backend.js
# 预期：代码被压缩，变量名缩短，不可直接阅读
# 第一行应为 ESM banner：import{createRequire}from"module";const require=createRequire(import.meta.url);
```

#### 验证 3：bundle 可独立运行（Server 模式）

```bash
cd packages/backend
DATA_DIR=/tmp/kw-bundle-test node dist-bundle/backend.js
# 预期：Backend 启动成功，终端输出监听端口信息
# Ctrl+C 退出
```

#### 验证 4：Electron 模式使用 bundle

1. 启动 Electron 开发模式：`npm run dev`
2. 正常使用各项功能：搜索、创建节点、对话、考试
3. **预期**：所有功能正常，Backend 进程通过 bundle 启动
4. 查看 Electron 主进程终端，确认 Backend 启动日志中路径包含 `backend.js`（而非 `dist/server-main.js`）

> **注意**：开发模式（`ELECTRON_DEV=true`）仍使用 tsc 编译的 `dist/`，不走 bundle。只有打包后的 Electron 应用才使用 bundle。要验证打包后的 bundle 集成，需执行 `npm run pack -w packages/electron` 后运行打包产物。

---

### #9 日志清理

**验证方式**：搜索敏感信息 + 运行时检查

#### 验证 1：API Key 脱敏

```bash
# 搜索所有源码中的日志输出，确认无裸露 API Key
cd /home/zaczh/workdir/knowledge_map
grep -rn "api_key\b" packages/backend/src/ packages/electron/src/ --include="*.ts" | grep -v "test\." | grep -v "redact" | grep -v "\.d\.ts"
# 预期：无结果（或只有 redactApiKey 函数定义和调用）

grep -rn "apiKey\b" packages/backend/src/ packages/electron/src/ --include="*.ts" | grep -v "test\." | grep -v "redact" | grep -v "\.d\.ts" | grep -v "api_key_redacted"
# 预期：无裸露输出
```

#### 验证 2：绝对路径脱敏

```bash
# 搜索日志中的绝对路径模式
grep -rn 'dataDir=' packages/electron/src/ --include="*.ts" | grep -v "test\."
# 预期：日志中使用 <data> 替代绝对路径，如 dataDir=<data>
```

#### 验证 3：运行时日志检查

1. 启动应用，配置一个 LLM（填入 API Key）
2. 发起一次对话
3. 查看终端日志输出
4. **预期**：API Key 只显示前 4 位 + `***` + 后 4 位（如 `sk-a***bcd1`）
5. **预期**：LLM 请求/响应不包含完整 body（只记录 model、token count、duration）
6. **预期**：绝对路径显示为 `<data>/...`

#### 验证 4：DEBUG_LLM 开关

```bash
# 设置环境变量后启动，确认详细日志输出
DEBUG_LLM=true npm run dev
# 发起对话后，终端应输出 LLM 请求/响应的详细信息（body_preview、response_headers 等）
```

---

### #10 版本号 & 分支策略

**验证方式**：文件检查

```bash
# 确认所有 package.json version 为 1.0.0
grep '"version"' package.json packages/*/package.json
# 预期输出：每个文件都显示 "version": "1.0.0"

# 确认 CLAUDE.md 包含 Release 分支维护原则
grep -A5 "Release 分支维护原则" CLAUDE.md
# 预期：输出包含 5 条维护规则
```

---

### #14 反馈入口

**验证方式**：UI 交互验证

#### 验证 1：桌面端 — LeftSidebar 反馈按钮

1. 启动应用（桌面端 / PC 浏览器窗口宽度 > 767px）
2. 查看左侧 LeftSidebar 底部图标组
3. **预期**：在颜色主题切换按钮和退出按钮之间，有一个信封图标按钮，hover 提示"用户反馈"
4. 点击该按钮
5. **预期**：系统默认邮件客户端打开，收件人 `feedback@example.com`，主题 `KnowledgeWorld 用户反馈`

#### 验证 2：移动端 — MoreActionSheet 反馈选项

1. 在移动端视图（窗口宽度 ≤ 767px 或使用手机浏览器）
2. 点击底部导航栏的"更多"按钮，打开 MoreActionSheet
3. **预期**：在"设置"和"登出"之间，有"📧 用户反馈"选项
4. 点击该选项
5. **预期**：MoreActionSheet 关闭 + 系统邮件客户端打开，收件人和主题同上

#### 验证 3：Electron 模式

1. 在 Electron 桌面应用中点击 LeftSidebar 的反馈按钮
2. **预期**：系统邮件客户端打开（Electron 的 `<a href="mailto:...">` 会触发系统默认邮件程序）

---

### #20 应用图标

**验证方式**：配置检查 + 打包验证

#### 验证 1：图标文件存在

```bash
ls -la packages/electron/build/icon.png
# 预期：文件存在，约 1.2 MB，1024x1024 PNG

# 确认尺寸
file packages/electron/build/icon.png
# 预期：PNG image data, 1024 x 1024
```

#### 验证 2：electron-builder.yml 配置正确

```bash
grep -A2 "icon:" packages/electron/electron-builder.yml
# 预期：win.icon 和 mac.icon 均指向 build/icon.png
```

#### 验证 3：打包后图标显示（需在对应平台执行）

```bash
# Windows 上执行
npm run pack -w packages/electron
# 预期：生成的 .exe 安装包和快捷方式显示正确图标

# Mac 上执行
npm run pack -w packages/electron
# 预期：生成的 .dmg 和 .app 显示正确图标
```

> **注意**：图标实际显示效果只能在打包后的安装包中验证。开发模式下 Electron 使用默认图标。

---

### #24 隐私政策

**验证方式**：UI 交互 + 数据验证

#### 验证 1：设置面板 — 隐私政策链接

1. 启动应用，打开设置面板
2. 滚动到底部，找到"法律与隐私"区域
3. **预期**：看到两个并排按钮："隐私政策"（蓝色文字）和"最终用户许可协议"（蓝色文字）
4. 点击"隐私政策"
5. **预期**：弹出模态窗口，标题"隐私政策"，内容包含数据存储、第三方服务、数据收集等章节
6. 关闭模态窗口
7. 点击"最终用户许可协议"
8. **预期**：弹出模态窗口，标题"最终用户许可协议"，内容为 LICENSE 文件中的 EULA 全文

#### 验证 2：隐私政策内容完整性

打开隐私政策模态窗口后，确认包含以下章节：
- ✅ 1. 数据存储（本地存储、不上传）
- ✅ 2. 第三方服务 — 大语言模型（LLM）（对话内容发送到 LLM 服务商）
- ✅ 3. 数据收集（不收集个人信息、不使用分析工具）
- ✅ 4. 崩溃报告（可关闭）
- ✅ 5. 数据安全（API Key 本地存储）
- ✅ 6. 数据删除（手动删除数据目录）
- ✅ 7. 儿童隐私
- ✅ 8. 政策变更
- ✅ 9. 联系方式（feedback@example.com）

#### 验证 3：数据迁移 — privacyPolicyAccepted 字段

```bash
# 检查 config.json schema 包含 privacyPolicyAccepted 字段
grep -n "privacyPolicyAccepted" packages/shared/src/schemas/config.ts
# 预期：字段定义存在，类型 boolean，默认 false

# 检查数据迁移器 V4→V5
grep -n "V5\|privacyPolicyAccepted" packages/backend/src/services/data-migrators.ts
# 预期：V4→V5 迁移器存在，为旧数据添加 privacyPolicyAccepted: false
```

#### 验证 4：acceptPrivacyPolicy API

```bash
# 启动 Server 模式
cd packages/backend && npm start

# 调用 API
curl -X PUT http://localhost:3000/api/config/{userId}/accept-privacy-policy
# 预期：返回 {"ok": true}

# 检查 config.json
cat data/{userId}/config.json | grep privacyPolicyAccepted
# 预期：privacyPolicyAccepted: true
```

#### 验证 5：移动端适配

1. 在移动端视图打开设置面板
2. 点击"隐私政策"
3. **预期**：模态窗口全屏显示（无圆角，占满屏幕），内容可滚动
4. 关闭后点击"最终用户许可协议"
5. **预期**：同样全屏显示 EULA 内容

---

## 已推迟到 1.1 的任务

| # | 任务 | 推迟原因 |
|---|---|---|
| 3 | 崩溃收集 / 错误上报 | 不想搞了，后续版本再考虑 |
| 6 | 数据备份 / 恢复机制 | 推迟到后续版本 |
| 13 | 数据迁移提示 | 不想做了，后续版本再考虑 |
| 15 | 审核子 Agent 验证 | 推迟到后续版本 |
| 16 | 右键菜单标识节点已掌握 | 以后再做，不包含在 1.0.0 |
| 17 | 复习错题 | 交互流程复杂，1.0 时间不够 |
| 22 | 系统托盘 | 还没做，先不做 |
| 23 | 键盘快捷键（除搜索外） | 搜索已实现，其余不包含在 1.0.0 |
| 25 | 多语言 i18n 基础架构 | 没做，推迟到后续版本 |
| 26 | CHANGELOG | 不做了，后续版本再考虑 |
