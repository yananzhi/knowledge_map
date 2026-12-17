# B0 正交场景设计：Skill 地基（registry + activate_skill + run 系统拼装）

> 日期：2026-09-08 ｜ 范围：只做 B0（`长程Skill纵切计划.md`），不接线、不改现有行为
> 新增文件（4 个，均未被现有代码 import）：`agents/skills/types.ts`、`agents/skills/loader.ts`、
> `agents/skills/activate-skill-tool.ts`、`agents/runtime/skill-loop.ts`（+ types 并入其中若不足 30 行则合入 loader/types）

## 设计决策（冻结）

1. Registry 是纯内存注册表（Map 语义），manifest 现阶段由代码定义，不读文件（文件化是 Phase 5 的事）。
2. `register` 非法/重复 → 直接 `throw Error`（与 services 层风格一致），不用 Result 包装。
3. `activate_skill` 未知 skill → 返回 error 型 `ToolResult`（LLM 可见、可自纠），不抛异常；
   唯一抛异常的路径是 `onActivated` 回调本身抛错，工具负责 catch 转 error 结果（TS 规则：async 必须显式处理错误）。
4. 重复激活同一 skill → 成功 + `data.already_active=true`（幂等，LLM 重试安全），`onActivated` 每次都调（审计完整）。
5. `reason` 必须非空（逼 LLM 给出理由，可回放归因）；`skill` 非空。
6. `buildNextRunSystem` 幂等：已含 skill section 标记则不再追加（防 run3/run4 重复膨胀）。
7. tool metadata：`readOnly:true`（不碰文件系统）/`silent:false`（前端可见卡片）/`mapDirty:false`。
8. 零 `any`，对外接口全部显式类型；`inputSchema` 用 `jsonSchema`，运行时校验用 `zod`（跟随 `tools-schemas.ts` 惯例）。

## 正交维度

| # | 维度 | 取值 | 说明 |
|---|---|---|---|
| D1 | register 合法性 | valid / 空名 / 空白名 / 空描述 / 重复名 | 独立轴：校验与存储 |
| D2 | registry 查询 | get命中 / get未命中 / 空表list / 多表顺序 / 返回拷贝隔离 | 读路径 |
| D3 | manifest 渲染 | 空表→"" / 单skill / 多skill（header+逐行） | prompt 组装输入 |
| D4 | activate 执行 | 首激成功 / 未知skill / 空表未知 / 缺参 / 错型 / 空reason / 重复激活 / onActivated抛错 | 核心行为轴 |
| D5 | tool 元数据 | readOnly/silent/mapDirty/description/inputSchema-required | 静态契约 |
| D6 | 系统拼装 | 无skill原样返回 / 单skill追加 / 多skill顺序 / 幂等不重复 / 空base / 空instruction跳过 | run 间切换 |
| D7 | 集成 | tool 建后新注册 skill 可见（引用语义） | 跨模块轴 |

D1×D2×D3 不可合并（写/读/渲染三条独立路径）；D4 内部 8 取值各占一条独立错误/成功路径，不可合并；
D6 幂等与追加是两条路径（首拼 vs 已含标记）。
