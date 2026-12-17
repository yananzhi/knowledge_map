# 聊天框创建用户 Skill（内置 skill-author）— 设计与实施计划

> 日期：2026-09-18 ｜ 状态：**已实现，测试绿**（真机 3/3、mock e2e 7/7、单测 18/18）｜ 分支：dev
> 需求（用户原话）：在系统里内置一个 Skill，支持用户在聊天框创建用户 Skill；
> 创建前必须 list 已有 Skill 让 LLM 判断是否重复/易混淆，重复就给"不要重复建"的建议。
> 上游：`docs/全面skill化/5. 基础设施plan_2/M10-*.md`（用户 Skill 读写/UI 已落地）、
> `docs/全面skill化/5. 基础设施plan_2/M11-拆分形态支持详细设计.md`（声明式工具装配）。

## 实施结果（2026-09-18）

| 验证 | 结果 |
|---|---|
| `src/agents/skills/overlap.test.ts` + `src/agents/tools/skill-authoring-tools.test.ts` | **18/18 pass** |
| `src/agents/skill-author-flow.test.ts`（mock e2e，7 用例） | **7/7 pass** |
| `src/test-real/skill-author-real.test.ts`（真机 3 用例） | **3/3 pass** |
| 前端入口：`SkillsPanel.test.tsx` + `ChatPanel.test.tsx` + `Layout.mobile.test.tsx` | 新增 4 例全绿；**全量前端 96 文件 / 984 pass / 2 skipped** |
| 存量 skill 相关套件（assembly-table / tool-slots / write-guard / canary / m6 / delegation / skills-service / …） | 全绿（含 4 处按新第 4 表项更新的期望值） |
| **`node scripts/test.mjs pre-commit`（项目提交前全量门）** | **PASS ×2**（含前端入口后复跑：shared / backend:mock 457.9s / frontend 75.2s / electron / audit，共 534.9s） |

真机证据（`plan/tmp/skill-author-real-run1.log`）：
- **R1 主流程**：`activate_skill → list_skills → save_user_skill(dry_run) → save_user_skill`，产出 `口算小擂台` 的 SKILL.md。
- **R2 与已有用户 Skill 重复**：`activate_skill → list_skills → read_user_skill → ask_user`，模型原话
  「你已经有一个做错题复盘的 Skill「错题复盘」(id=cuoti-fupan)…想怎么处理？」+ 选项（升级已有/仍要新建/取消）。
- **R3 与内置 batch 混淆风险**：`activate_skill(skill-author)`（未被 batch 抢走）→ `list_skills` → 向用户点出与内置批量能力的重叠并**不新建**，且未调 `start_batch`。


## 0. 决策记录（用户 2026-09-18 批准，全部按建议）

| # | 决策 | 结论 |
|---|---|---|
| D1 | Skill 名 | `skill-author`（kebab；`skill-creator` 与 DSH 对标源撞名） |
| D2 | 发现入口 | 自然语言（run1 manifest 行）+ 前端 SkillsPanel「用对话创建」按钮（暂缓，见 §6） |
| D3 | 落盘确认强度 | v1 软协议（instructions 要求 `ask_user` 确认）+ `dry_run` 预览；不做 `confirmed` 硬参数 |
| D4 | `delete` 工具 | v1 不做，删除留在 Skill 管理面板 |
| D5 | 重录策略 | 新入口用 `requiresSkillAuthoring` 门控 ⇒ 存量 59 份录制零失效；将来集中重录时再摘门 |
| D6 | 硬拦强度 | 只对**完全相同**的 title/description 硬拦（T1）；语义重叠交 LLM + 用户拍板；不做中文相似度启发式 |
| D7 | 读内置正文 | `read_user_skill` **拒绝**读内置（只给 description），不开口子 |
| D8 | T0 前置门 | `save_user_skill` 在本 run 未调过 `list_skills` ⇒ 直接拒绝（结构性，非话术） |

## 1. 三层判重（本特性的核心）

| 层 | 机制 | 落点 |
|---|---|---|
| T0 前置门 | 本 run 未调 `list_skills` 就 `save` → `result:"error"`，不落盘 | 工具闭包状态（`makeSkillAuthoringTools` 实例级，per-run） |
| T1 机械判重 | `title` / `description` 归一（NFKC + 折叠空白 + 小写）后**完全相同** → `dry_run` 报 `overlaps`；真实保存缺 `overlap_ack=true` → 拒绝 | `skills/overlap.ts`（纯函数）+ 工具 |
| T2 语义判重 | 触发条件撞车 / 与内置抢单 / 判不准就问用户 → 建议不建 or 缩窄 description | instructions 的「判重与混淆」章节 |

**陷阱一（已回归锁定）**：Skill ID 不能当判重键。`slugifySkillId` 对纯中文标题落 `skill`
（`skill-id.ts:18,33`；Stage 3 真机验收「分数练习 🎯」→ ID `skill`），每个中文标题都会撞 ID 并被
`uniqueSkillId` 改成 `skill-2`。判重键只能是 `title` + `description`。

**陷阱二**：判重列表必须**含内置**（`list_skills` 返回 ts-builtin/project-file/user-file 三段）。
面板隐藏内置是给**人**看的（2026-09-18 UI 变更）；模型判重时内置是最强的抢单者且不可覆盖。

## 2. 生产链路（run1 → runN）

```
run1 : registry 注册 skill-author（受 requiresSkillAuthoring 门控）→ manifest 多一行
       + activate_skill（写保护：激活后本轮所有写被拦）
runN : system += instructions 全文；工具 = BASE(25) + skill-authoring 3 件（无 activate_skill）
       写白名单 = writableToolNames（save_user_skill 放行；create_node 等仍被拦）
```

工具集（`skills/tool-slots.ts` 槽位 `"skill-authoring"`）：

| 工具 | readOnly | 职责 |
|---|---|---|
| `list_skills()` | ✓ | 全量列表（内置+项目+用户），带 `effective`/`reason`；**判重唯一事实来源** |
| `read_user_skill({skill_id})` | ✓ | 只读用户自己的 SKILL.md 全文（改已有之前必读）；内置拒绝 |
| `save_user_skill({title,description,instructions,skill_id?,dry_run?,overlap_ack?})` | ✗ | T0/T1 门 + `SkillsService` 权威校验 + 落盘 |

`SkillsService` 新增 `previewCreate`/`previewWrite`（只校验不落盘）：把 ID 推导、`withSkillId` 盖章、
七道校验闸复用同一份实现，工具侧**不复刻校验**（`createSkill`/`writeSkill` 重构为共用 `planCreate`）。

## 3. 改动清单

| # | 文件 | 动作 |
|---|---|---|
| F1 | `packages/backend/src/agents/skills/overlap.ts` | 新增（纯函数：归一 + 同名/同描述判定 + 排除自己） |
| F2 | `packages/backend/src/agents/skills/skill-author/definition.ts` | 新增（manifest + instructions + toolGroups） |
| F3 | `packages/backend/src/agents/tools/skill-authoring-tools.ts` | 新增（3 工具 + T0/T1 + dry_run） |
| F4 | `packages/backend/src/services/skills-service.ts` | 修改（`planCreate` 抽取 + `previewCreate`/`previewWrite`） |
| F5 | `packages/backend/src/agents/skills/tool-slots.ts` | 修改（`"skill-authoring"` 槽位） |
| F6 | `packages/backend/src/agents/skills/assembly-table.ts` | 修改（第 4 表项 + `requiresSkillAuthoring` 字段） |
| F7 | `packages/backend/src/agents/tools/index.ts` | 修改（`SkillBatchWiring.skillAuthoring` + 注册门） |
| F8 | `packages/backend/src/agents/agent-flow.ts` | 修改（`AgentFlowInput.skillAuthoring` + 注册门 + wiring 透传 + `buildActivatedRunReminder` 分支） |
| F9 | `packages/backend/src/routes/chat-send-routes.ts` | 修改（生产 `skillAuthoring: true`） |
| F10 | `packages/frontend/src/components/ChatPanel/ChatPanel.tsx` | 修改（`ChatPanelHandle.prefillInput`：外部预填输入框，只填不发） |
| F11 | `packages/frontend/src/components/SkillsPanel/{SkillsPanel,SkillsSection}.tsx` | 修改（`onCreateByChat` 入口按钮「用对话创建」，缺席不渲染） |
| F12 | `packages/frontend/src/components/Layout/SharedOverlays.tsx` | 修改（三步接线：关面板 → 移动端切 chat 视图 → `prefillInput(话术)`） |
| F13 | `packages/frontend/src/i18n/{zh-CN,zh-TW,en-US}.json` | 修改（`settings.skills.createByChat` / `createByChatPrompt` 三语言） |

受影响既有测试（预期改动）：`assembly-table.test.ts`（3→4 行、delegationOrder 末位、withRuntimeSkills 序）、
`tool-slots.test.ts`（槽位表 + 新槽位用例）、`skill-assembly-write-guard.test.ts`（白名单数据面加 skill-author）。

## 4. 测试清单（先写后实现）

| 文件 | 用例 |
|---|---|
| `agents/skills/overlap.test.ts`（单测） | 同名/同描述/两者都中/改自己排除/中文标题不因 ID 回落误报/空 title 不比/内置参与比较 |
| `agents/skills/skill-authoring-tools.test.ts`（单测） | list 剥 filePath；T0 拒绝且不落盘；dry_run 不落盘；落盘 frontmatter 正确；T1 同名拒→ack 放行；与内置同描述报 ts-builtin；read 内置拒绝；超限透传；改已有覆盖同一 ID |
| `agents/skill-author-flow.test.ts`（**mock e2e**） | ①主流程（含 ask_user 确认真实续跑+落盘）②T0 ③同名重复建议不建 ④与内置同描述 ⑤改已有同一 ID ⑥开关门控（不带 flag 时 activate 报未知 + manifest 无该行）⑦执行轮白名单（save 放行 / create_node 拦） |
| `test-real/skill-author-real.test.ts`（真机） | R1 与系统（batch）重复 → 激活 + 建议不重复建；R2 与已有用户 Skill 重复 → 指出已有；R3 全新需求主流程 → 落盘 |

## 5. 红线 / 不做

- 不动 `CURRENT_DATA_VERSION` / `CURRENT_FORMAT_VERSION`（SKILL.md 不在版本化数据里，`title` 可选缺席即回落）。
- 不动既有三 Skill 的 manifest/instructions 一字（`requiresSkillAuthoring` 缺省关闭 ⇒ 存量装配字节冻结）。
- 不引入新依赖（归一用内置 `String.normalize("NFKC")`，相似度判断交 LLM）。
- 不做用户 Skill 带工具（那等于把工具权限交给用户文本，属另一个设计）。

## 6. 遗留 / 后续

- **集中重录 + 摘 `requiresSkillAuthoring` 门**（Phase-5 式一次性动作）：摘门时同时删掉
  `run-case.ts` `computeCurrentPromptHash` 的"录制基线不跟生产"过滤并更新 `guided-learning-hash` 基线。
- 真机选路负样本集（"帮我建三个页面" 不得激活 skill-author；已覆盖反向的 R3）。

### 前端入口（D2 另一半）已实现（2026-09-18 第二轮）

`SkillsPanel` 头部新增「用对话创建」次级按钮 → `SharedOverlays` 三步接线：
**关面板** →（移动端）**切回 chat 视图** → `chatPanelRef.current.prefillInput(t("settings.skills.createByChatPrompt"))`。
刻意**只预填不发送**：用户要先能改那句话（`ChatPanelHandle.sendMessage` 仍在，将来若要做"一键发送"改一个词即可）。
测试：`SkillsPanel.test.tsx`（入口渲染/回调/缺席不渲染）、`ChatPanel.test.tsx`（`prefillInput` 预填值 + 不产生 sendMessage）、
`Layout.mobile.test.tsx`（预填 + 切 chat 视图 + 不发送）。

## 7. 实施中新增的两处设计决定（记录用）

1. **录制基线刻意不跟生产**：`computeCurrentPromptHash`（`test-cases/_runner/run-case.ts`）过滤掉
   `requiresSkillAuthoring` 表项，使存量 59 份录制的 `prompt_hash` 继续有效；代价是该函数与生产 run1
   差一行（生产传 `skillAuthoring: true`）。这是 D5 分期的落地方式，注释已钉在代码里。
2. **避免模块求值环**：`skill-authoring-tools.ts` **不**静态 import `skills-service`（服务层要 import
   装配表 ⇒ 装配表 → tool-slots → 工具实现 → 服务层 → 装配表，从 tool-slots 入口进会命中
   `SKILL_TOOL_SLOTS` 的 TDZ）。改为 `ToolContext.skillsService` 依赖注入（`tools/index.ts` 构造）。
   槽位工具名单独放叶子模块 `skills/skill-author/tool-names.ts`，供装配表做写白名单。
