# 基础设施 Plan 2 · 详细设计（M8–M11）

> **实现状态（2026-09-19 核对）：M8 ✅ / M9 ✅ / M10 ✅ / M11 ✅（D2 被 M13 吸收）/ M12 ❌ 未实现。** 最新状态与剩余待办见 [`../6. 现状以及todo.md`](../6.%20现状以及todo.md)。

> 本目录是 [`../5. 基础设施plan_2.md`](../5.%20基础设施plan_2.md) 的**详细设计层**，
> 与 [`../4. 基础设施详细设计/`](../4.%20基础设施详细设计/) 同级同构：
> **总 plan 定"做什么、什么顺序、什么算成"；本目录定"具体怎么改、改哪几行、怎么测、怎么回滚"。**
>
> 拿着本目录到新 session 执行，顺序 **M8 → M9 → M10 → M11**。

---

## 0. 文档索引

| 阶段 | 文档 | 一句话交付 | 重录影响 |
|---|---|---|---|
| **M8** | [`M8-通知闭环详细设计.md`](M8-通知闭环详细设计.md) | 后台 batch 到终态后用户**必然**收到结果；有失败时 Agent 主动收尾；**Plan/Review/深审决策点各留一条聊天可见的结构化摘要（S-N1b）** | 零 |
| **M9** | [`M9-装配表泛化详细设计.md`](M9-装配表泛化详细设计.md) | Skill 装配从布尔 flag + 硬编码分支改为**声明式装配表**，加 Skill 不碰主循环 | 零（工具序字节锁） |
| **M10** | [`M10-用户Skill管理详细设计.md`](M10-用户Skill管理详细设计.md) | 用户能在设置里看见/新建/编辑/删除自己的 Skill，改完下一轮生效 | 零 |
| **M10-UI** | [`M10-用户Skill操作与UI设计.md`](M10-用户Skill操作与UI设计.md) | **操作全流程 + 界面设计（评审稿）**：O1–O8 操作、五个流程时序、600px 编辑器 wireframe、组件拆分、i18n 文案、15 个组件用例、**9 个待拍板决策点** | 零 |
| **M12** | [`M12-聊天框命中率UI详细设计.md`](M12-聊天框命中率UI详细设计.md) | **独立小目标**：聊天框命中率 UI 对标 DSH（双图标 pill + 互斥弹窗）；含 `ver: 1→2` 显式解冻与兼容三条 | 零（report 默认输出冻结） |
| **M11** | [`M11-拆分形态支持详细设计.md`](M11-拆分形态支持详细设计.md) | `SkillDefinition` 声明式工具装配 + 子代理 spec 与 Skill 关系定案 → **拆 Skill 的地基** | ⚠️ 动提示词，全阶段完成后统一收口 |

**上游材料（执行前必读一遍）**：

| 文档 | 读它做什么 |
|---|---|
| [`../5. 基础设施plan_2.md`](../5.%20基础设施plan_2.md) | 总 plan：目标/非目标/阶段/红线/决策记录/交接章（§13–§16） |
| [`../1. 目标.md`](../1.%20目标.md) | 判成标准原文（"加一类能力不碰主循环"） |
| [`../2. 现状.md`](../2.%20现状.md) | 提示词与工具的现状盘点（§4 工具是大头、§5 子代理另一套体系、§8.3 切分优先级） |
| [`../3. deepseek-harness对标.md`](../3.%20deepseek-harness对标.md) | 抄什么不抄什么（P0 动态内容通道、P0 目录形态、P1 默认瘦） |
| [`../4. 基础设施plan.md`](../4.%20基础设施plan.md) | M0–M7 已完成的内容（本目录**不重复**造测量/文件源/热加载） |

---

## 1. 与 folder 4 的关系（不要重复造）

folder 4 的 M0–M7 已全部合入代码并通过 `node scripts/test.mjs smoke`（2026-09-17 实测 PASS 160.5s）。
本目录的 M8–M11 **建立在它们之上**，以下是可直接复用的既有能力，**不要重做**：

| 既有能力 | 出处 | 本目录谁在用 |
|---|---|---|
| 装配字节哈希（三元组） | `agents/assembly-hash.ts` | M9/M11 的金丝雀判据 |
| 工具序快照字节锁 | `agents/tools/tool-order-snapshot.test.ts` | M9/M11 的回归门 |
| Skill 文件源 + 多根 rank + 内置保护 | `agents/skills/file-source.ts` | M10 的存储与裁决（已就绪） |
| Skill 热加载（turn 起点观测 + 每 turn 重读） | `agents/skills/watcher.ts`、`agent-flow.ts:571` | M10 的"下一轮生效"语义（已就绪） |
| Skill registry（manifest digest 门控） | `agents/skills/loader.ts` | M9/M10/M11 |
| 会话缓存测量三层 | `agents/trace.ts`、`services/cache-stats-service.ts` | 与 M8–M11 正交，但 M8 的回推会影响会话 revision |

---

## 2. 跨文档冻结契约（擅改即回滚重走）

以下面在 M8–M11 全程**不得变更**。任何一份详细设计若需要动它，必须先回改总 plan 并说明理由。

1. **提示词零改动**：BASE_SYSTEM_PROMPT、三 Skill 的 instructions、所有工具 description、子代理 prompt —— M8/M9/M10 一字不动（M11 的 D2 例外，但必须单独论证并接受重录）。
2. **run1 / runN 工具集与顺序逐字节不变**：`agent-flow.ts:667-689` 产出的工具 key 序列是冻结面。
3. **`SkillDefinition` 的既有三字段语义不变**：`manifest.name`（kebab-case、非空）、`manifest.description`、`instructions`；`source` 是顶层 provenance，**不进三字段比对**（`file-source.ts:388-394`）。
4. **rank 数值语义不变**：数值小者赢（`TS_BUILTIN_RANK=0` < `USER_FILE_RANK=100` < `PROJECT_FILE_RANK=200`），内置**永不被文件覆盖**。
5. **热加载语义不变**：turn 起点快照 + 每 turn 重读 ⇒ **下一轮生效**（**不是**"立即生效"）。
6. **`CURRENT_DATA_VERSION` 不动**：M8 新增的 `tasks/*.terminal-reported.json` 是**旁路 marker，不是数据 schema**。
7. **双模式不可互伤**：`desktop`(Electron) 与 `server`(Fastify) 当前**都用 `HttpTransport`**（`packages/frontend/src/index.tsx:26-32`），IPC 只剩桌面专属操作（`electron/src/desktop-ipc.ts:4-9`）⇒ 新增 HTTP 路由天然双模式可用；但改共享层（`agents/`、services）必须双模式验证。

---

## 3. 阶段切分与执行约定

### 3.1 顺序与依赖

```
M8（通知闭环）
  └─ 独立，无前置。先做，因为它是"承诺违约"的修复
M9（装配表泛化）
  └─ 独立于 M8。做完后 M11-D1 才有归宿
M10（用户 Skill 管理）
  └─ 独立。依赖 M3/M4/M5 已就绪
M11（拆分形态支持）
  └─ D1 依赖 M9 完成；D2/D3 是决策 + 收口
```

### 3.2 每阶段的执行流程

**不启用 `dev-with-tdd-review` skill**（项目约定：该 skill 仅在用户明确点名时使用）。走**普通开发流程 + TDD**：

| 步 | 动作 | 门 |
|---|---|---|
| 1 | 读本阶段详细设计的 §1 现状基线，**自己复跑核对**（行号可能漂移） | 基线确认 |
| 2 | 读 §"需现场确认清单"，逐条查实，结论写进 `plan/tmp/` | 无臆测 |
| 3 | **先写失败测试**（缺失功能/既有 bug 一律先红） | 红 |
| 4 | 按 §"TODO 实施清单"分 T 项实现 | 逐项绿 |
| 5 | 跑单文件测试 + `node scripts/test.mjs smoke` | 全绿 |
| 6 | 打金丝雀（§"字节影响"节要求的 hash / 快照断言） | 字节一致 |
| 7 | 归档实施记录到 `plan/tmp/milestone-*.log` | 有凭证 |
| 8 | 提交（总 plan §13.5 流程） | — |

### 3.3 测试落位约定

- 后端新测试：`packages/backend/src/agents/**/xxx.test.ts`，与实现同目录。
- 默认落入 **smoke-slow**；**快用例推荐顺手注册进 `scripts/smoke.manifest.json`**（backend 段按字母序插入）。
- 不注册也不影响最终门（`pre-commit` = smoke ∪ smoke-slow 覆盖全量），只影响日常反馈面。
- 前端新测试：与组件同目录 `*.test.tsx`（vitest）。

### 3.4 重录策略（已拍板，见总 plan §9.1）

**中间态只跑 `cd packages/backend && npm run test:real:force`，不落录制；全部阶段做完再统一 `record`。**

- 现状录制量：`recorded-responses.json` **59 份**、`test-real` **74 个文件**、`test-cases` **83 个**。
- 代价：中间态无法用 real 用例回归 ⇒ **因此 M8/M9/M10 必须做到字节不变**，把重录需求压到 M11-D2。
- 每份详细设计的 §"字节影响与重录分析"节必须给出本阶段的**重录影响矩阵**。

### 3.5 命令速查

```bash
node --version                                   # 必须 v20.19.1
cd packages/backend && node --import tsx --test src/agents/orchestrator/xxx.test.ts
node scripts/test.mjs smoke                      # 快圈 ~160s
node scripts/test.mjs smoke-slow                 # 慢圈
node scripts/test.mjs pre-commit                 # 全量 mock
npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend && npm run build -w @knowledge-world/frontend
cd packages/backend && npm run test:real:force   # 真实 LLM，不落录制
```

---

## 4. 里程碑与总出口

| 里程碑 | 包含 | 出口 |
|---|---|---|
| MS6 通知闭环 | M8 | 终态后用户无需追问即收到结果；有失败时 Agent 主动收尾；Plan/Review/深审决策点聊天可见；幂等；纯取消不打扰 |
| MS7 声明式装配 | M9 + M11-D1 | "加第 4 个 Skill 只加 1 文件 + 1 表项且 `agent-flow.ts` 零 diff" 用例全绿 |
| MS8 用户可定制 | M10 | 设置页 CRUD 可用；改完下一轮生效；内置不可改；非法内容被拒 |
| MS9 地基完成 | M11-D2/D3 定案 | 拆 Skill 的写法不再分叉 |

**最终门**（全部阶段完成后一次性跑）：

```bash
node scripts/test.mjs smoke
node scripts/test.mjs smoke-slow
node scripts/test.mjs pre-commit
```

---

## 5. 维护说明

- 本目录文档为**执行前定稿**；执行中发现的偏差（行号漂移、方案被推翻）应**回写文档**，不要只留在对话里。
- 每份详细设计末尾保留 **§ 实施记录** 节，执行完按 T 项逐条填（命令 + 数字 + 结论），与 folder 4 的 `M7-...设计.md:657 §12` 同体例。
- 本目录与总 plan 冲突时，**以总 plan 的 §12 决策记录为准**；总 plan 未覆盖的细节以本目录为准。
- 目录名 `5. 基础设施plan_2` 与 plan 文件同名（folder 4 用的是"详细设计"后缀）；如需与 folder 4 完全对齐，可整体重命名，**不影响文档内相对链接之外的东西**（链接需同步更新）。
