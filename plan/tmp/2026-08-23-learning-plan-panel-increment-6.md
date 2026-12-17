# 增量 6：学习计划路由 + LearningPlanPanel（正交设计与执行跟踪）

> 09 §13「阶段 2」落地。增量 1-5 已完成（Agent 七工具可创建/推进计划、plans_summary 已注入上下文），
> 本增量把计划从"只有 Agent 能看见"变成"用户可见可手动操作"。
> 流程：dev-with-tdd-review 七步。基线已验证（2026-08-23 backend mock 1986/1990 绿，
> 仅预存 llm-logging-fetch×4 + cc4 flaky，见 2026-08-23-profile-increment-1-3-implementation.md §0）。

## 0. 探索结论（架构决策依据）

| 决策点 | 结论 | 依据 |
|---|---|---|
| 传输层 | **双模式都走 HTTP**，无新增 IPC channel 必要 | `http-transport.ts` channelToHttpRequest：`_url`/`_method`+剩余参数序列化为 JSON body；electron `desktop:*` IPC 仅管数据目录/状态/菜单 |
| 路由模式 | 照 `routes/profile.ts`：route 文件内 `new LearningPlanService(app.mapService)`，app.ts 注册一次双模式共用 | profile.ts:20-22、app.ts:110 |
| 类型归属 | `AdvanceAction`(+zod schema)/`PlanNext`/`LearningPlanSummary` 下沉到 `@knowledge-world/shared`，service import + re-export | 前端 api/组件需要类型；避免复制两份。纯 TS 类型迁移，**不改持久化格式，不 bump CURRENT_DATA_VERSION** |
| 面板形态 | SharedOverlays overlay（open/onClose）+ LeftSidebar / MoreActionSheet 入口 | ProfilePanel 先例（05 文档的 TabBar 方案已被实际代码演进取代——ProfilePanel 自己也走了 overlay 路线） |
| 跨实例并发 | 路由实例与 agent tools 实例（tools/index.ts:60 每 turn new）各有独立 runExclusive 队列，互不互斥 | 与 MapService 现状一致（tools 每 turn new MapService vs app.ts 单例），接受为已知限制，记跟进项 |
| 详情新鲜度 | **每次展开卡片都重新 fetch 详情**；advance 成功后同时刷新详情+列表 | 避免 agent 同 turn 写盘后的 stale 缓存问题，不做复杂失效逻辑 |

## 1. API 契约

```
GET  /api/learning-plans/:userId?status=probing,active   → LearningPlanSummary[]（缺省=IN_PROGRESS 四态）
GET  /api/learning-plans/:userId/:planId                 → LearningPlan（未命中 404）
POST /api/learning-plans/:userId/:planId/advance         → { plan, next }
     body: { action: AdvanceAction }（zod AdvanceActionSchema 校验）
```

错误映射（req.log 先行，遵守日志规范）：

| 条件 | 码 |
|---|---|
| userId 不过 path-guard | 400 |
| query status 含非法枚举值 / body.action zod 失败 / 缺 action | 400 |
| 服务抛错含 `not found`（plan/prerequisite/concept/application） | 404 |
| `illegal transition` / `progress actions are locked` / `is skipped` / `no pending task` | 400 |
| 其它 | 500 |

## 2. 改动清单

| 包 | 文件 | 改动 |
|---|---|---|
| shared | `src/schemas/learning-plan.ts` | +`AdvanceActionSchema`（zod discriminated union）、`AdvanceAction`、`PlanNext`、`LearningPlanSummary` 类型；index 导出 |
| backend | `services/learning-plan-service.ts` | 删本地类型定义改从 shared import 并 re-export（公开面不变，增量3测试零改动目标） |
| backend | `routes/learning-plan-routes.ts` | 新增三路由 |
| backend | `app.ts` | register learningPlanRoutes |
| backend | `routes/learning-plan-routes.test.ts` | 路由用例（node:test + inject，profile.test.ts 模式） |
| frontend | `services/api/learning-plan.ts` (+index 导出) | apiListLearningPlans/apiGetLearningPlan/apiAdvanceLearningPlan |
| frontend | `components/LearningPlanPanel/LearningPlanPanel.tsx` (+test) | 面板组件 |
| frontend | `components/Layout/useLayoutState.ts` / `types.ts` | `learningPlansOpen`/`setLearningPlansOpen` |
| frontend | `components/Layout/SharedOverlays.tsx` | 挂载面板 |
| frontend | `DesktopLayout.tsx` + `LeftSidebar.tsx` | 桌面入口 prop+按钮 |
| frontend | `MobileLayout.tsx` + `MobileBottomNav.tsx` | 移动入口（MoreActionSheet 行） |
| frontend | `i18n/{zh-CN,en-US,zh-TW}.json` | `learningPlans.*` 键组 |

## 3. 组件行为细则

- 打开时 `apiListLearningPlans`；loading 态 / 空态文案「暂无进行中的学习计划」/ 错误态
- 卡片：goal + 进度 `N/M` 条 + 状态徽章；点击切换展开，展开即 fetch 详情
- 分区固定序：用途概览（purpose 非空才显示）→ 前置检查（非空才显示）→ 核心知识点 → 综合应用（非空才显示）
- concepts 按 parent_id DFS 渲染（root=parent_id 为 null 或指向不存在 id 的 orphan 兜底按 root），深度缩进
- `summary.next.phase` 对应分区头打「当前」标；ref 命中的条目高亮
- 操作按钮（全部经 apiAdvanceLearningPlan）：
  - 计划级：probing/planning→「开始」；active→「暂停」；paused→「继续」；非终态→「放弃」（两步内联确认：先点变红「确认放弃」，再点执行，点别处还原）
  - 前置项（plan 进行中且条目 pending/active）：「已掌握」(done)、「跳过」(skipped)
  - 概念任务 pending：「完成」(task_done concept_id)；概念 pending：「跳过概念」
  - 应用条目 pending：「完成」/「跳过」
- advance 失败：条目旁错误文案，不崩；成功后刷新该详情 + 列表摘要
- userId 取 `getUserId()`（同 ProfilePanel）

## 4. 正交维度

| 维度 | 轴 |
|---|---|
| A 读路由 | list 空/非空默认过滤/status 单值/多值/非法值；detail 命中/未命中 |
| B 写路由 | 各 action 透传生效并落盘/zod 拒绝/plan 404/子实体 404/非法转移 400/终态锁定 400/userId×3 |
| C shared schema | 合法 action 通过/未知 type 拒绝/缺字段拒绝/service 类型兼容（tsc） |
| D api 层 | 三函数 URL/method/body 组装 |
| E 组件加载 | loading/空/错误/open 才拉取/unmount cancelled |
| F 组件展示 | 卡片摘要/展开懒加载/分区条件渲染/DAG 缩进含 orphan 兜底/任务徽章/next 高亮 |
| G 组件操作 | 各 action 参数正确/成功刷新/失败提示/放弃两步确认/计划级按钮随状态显影 |
| H 双端接线 | useLayoutState state、SharedOverlays 挂载、LeftSidebar 与 MoreActionSheet 入口回调 |

## 5. 用例清单（TDD 先红后绿，~36）

**backend route（17）**
1. GET list 空数据 → 200 `[]`
2. GET list 两 plan（一进行中一 completed）→ 默认仅进行中
3. `?status=completed` 单值过滤
4. `?status=active,paused` 多值过滤
5. `?status=bogus` → 400
6. GET list 非法 userId → 400
7. GET detail 命中 → 200 全量结构（prerequisites/concepts[].tasks/applications）
8. GET detail 未命中 → 404
9. GET detail 非法 userId → 400
10. POST advance task_done → 200 `{plan,next}` 且再次 GET 可见落盘效果
11. POST advance start：probing→active
12. POST advance 非法转移（如 probing→pause）→ 400
13. POST advance 终态 progress action（completed+task_done）→ 400 locked
14. POST advance plan 不存在 → 404
15. POST advance action 未知 type / 缺 type → 400（zod）
16. POST advance set_prerequisite_status 子实体不存在 → 404
17. POST advance 缺 action 字段 / 非法 userId → 400

**frontend api（4）**
18-20. 三函数分别断言 channel/_url/_method/body 组装（注入 mock Transport）
21. GET 不带多余 body（query 拼 URL）

**组件（~15，vitest + RTL，vi.mock api 模块同 ProfilePanel.test）**
22. open→loading→列表渲染；closed 不拉取
23. 空列表空态文案
24. 拉取失败错误态
25. 卡片渲染 goal/进度 N/M/状态徽章
26. 点卡片展开→fetch 详情；再点收起
27. 切换展开另一卡片→重新 fetch（新鲜度策略）
28. 分区条件渲染：purpose 空→无概览区；prerequisites 空→无前置区
29. concepts DAG：父前子后缩进；orphan parent_id 兜底为 root
30. 任务/条目状态徽章渲染
31. summary.next 阶段「当前」标
32. 任务「完成」→ advance(task_done) 参数正确→成功后刷新
33. advance 失败→错误文案且 UI 不崩
34. 计划级按钮随状态显影（probing 开始 / active 暂停 / paused 继续）
35. 放弃两步确认→第二步才 advance(abandon)；第一步可取消
36. prereq/application 条目动作参数正确

**接线（3）**
37. useLayoutState 返回 learningPlansOpen/setter（返回对象键断言）
38. SharedOverlays 渲染 LearningPlanPanel（props 透传 open/onClose）
39. LeftSidebar onLearningPlansClick / MobileBottomNav sheet 行触发 setter

## 6. 明确不做（记跟进项）

1. 面板内点任务直接开节点页：需 nodeId→htmlFile 解析（map 数据在 KnowledgeMap 内部，Layout 不持有），聊天/PageViewer 链路已覆盖
2. 用途概览「标记已读」：service 无对应 AdvanceAction，v1 仅展示 purpose+状态
3. focused_plan 持久记忆：v1 默认展开最近 updated 的 plan
4. 跨实例（路由 vs agent tools）runExclusive 不互斥：与 MapService 现状一致的已知限制

## 7. 执行跟踪

- [x] Step 3 用例先行（红）— 路由 17 用例先红（learning-plan-routes.test.ts Cannot find module）
- [x] Step 4 实现（shared → backend → frontend，每包编译验证）— shared 重编 + 三包 tsc 0 错 + 路由/面板 17+4+14 用例绿
- [x] Step 5 隔离子 agent review — task 工具连续 3 次空返回，降级自审：S6 stale closure 与 S8 duplicate key 两真 bug 已修并翻转回归；S7/S9 验证通过
- [x] Step 6 smoke 全绿 — shared/frontend/electron/audit 绿；backend 4 失败仅为预存 llm-logging-fetch（见 milestone-smoke-6.log）
- [x] Step 7 存档 milestone-smoke-6.log + commit（本次）
