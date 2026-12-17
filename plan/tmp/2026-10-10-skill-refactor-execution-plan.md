# Skill 系统重构：落地执行计划

> 设计输入：`docs/全面skill化/7. Skill系统重构/`（0 总纲需求 / 1 UI / 2 系统 / 3 影响落地 / 4 验收 E2E）。
> 状态：待用户评审，**评审通过前不执行任何步骤**。
> 日期：2026-10-10。

## 0. 总原则（每一步都遵守）

1. **小步独立可验**：每步有且仅有一个主题；结束状态必须可独立验证、可独立回滚（`git checkout -- <本步文件>` 或删本步新文件）。
2. **每步验证 = 新测试 + smoke**：先跑本步新增测试文件，再跑 `smoke` 全绿。命令（合规 Node，见 AGENTS.md，Windows PowerShell，项目根）：
   ```powershell
   $n20 = "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe"
   & $n20 --version   # 必须 v20.19.1
   # 新测试（包目录下，用包内既有单文件命令，例如 backend：node --import tsx --test <file>）
   & $n20 scripts/test.mjs smoke   # ~3min，不含 e2e/real
   ```
3. **新测试默认进 Smoke Slow**：新文件不进 `smoke.manifest.json`（manifest 圈外），步骤内显式点名跑；是否提进 manifest 由评审 gate 决定（改 manifest 本身是评审点）。
4. **bug 走 TDD**：步骤中发现 bug，先写失败测试（`BUG:` 前缀）→修→去前缀，见 AGENTS.md。
5. **Agent 不 commit 不 push**：分支/commit 由用户管（见 AGENTS.md 分支分工）。每步结束停下汇报：改了什么、测试结果、与设计的偏离、下步预览，等用户确认再走下一步。
6. **设计可改**：设两个评审 gate（GATE-1 在 P1 后、GATE-2 在 P3 后）。gate 上用户可改后面方案；改了先更新 `docs/7. Skill系统重构/` 对应章节再继续。
7. **录制/金标规矩**：改 prompt 文案→`refresh`（0 token）；换工具/路由结构→`record`；金标重 bake 只在 S18 集中做，中间步骤若红了金标先判“预期过期”还是“真回退”，前者记入 S18 清单、后者当步修。

## 1. 步骤总览

| 步 | 主题 | 阶段 | 产出 | 验证 |
|---|---|---|---|---|
| S0 | 基线 | — | 基线 smoke 结果 + real_llm 可用性确认 | smoke |
| S1 | 类型与解析（`load`） | P0 | 解析分岔，默认零行为变化 | 新单测 + smoke |
| S2 | 服务层校验（1000/50/判重） | P0 | kind 分流校验 + systemUsage | 新单测 + smoke |
| S3 | 开关文件与路由 | P0 | skills-state + kind/enabled 接口 + E7 按 D1 更新 | 新单测 + smoke |
| S4 | 注册表分区 + assembly 过滤 | P0 | 三桶 + 默认态字节零漂移红线 | 新单测 + smoke |
| S5 | 主 turn 装配（插入点） | P1 | Run1/RunN 常驻块 + 闲置零漂移红线 | 新单测 + smoke |
| S6 | 前端列表（徽标/开关/用量） | P1 | SkillsPanel 升级 | 组件测试 + smoke |
| S7 | 前端创建流（先问类型） | P1 | 类型 modal + 系统表单 + 危险确认 | 组件测试 + smoke |
| S8 | E2E-1/E2E-2 落盘执行 | P1 | 称谓+语气 E2E 通过，回填 §7 | e2e 单跑 |
| S8b | E2E-3 落盘执行 | P1 | 建页铁律 E2E 通过，回填 §7 | e2e 单跑 |
| GATE-1 | **用户评审** | — | 演示+定 P2/P3 细节 | — |
| S9 | batch 快照写 | P2 | TaskBatchSchema 快照字段 + 写入链路 | 新单测 + smoke |
| S10 | 下游读拼 A+B1 | P2 | planner/page-gen 拼块 + 前移句 | 新单测(mock) + smoke |
| S11 | 快照冻结验证 | P2 | 冻结单测 + 小真机冒烟 | 单测 + 1 真机 |
| S12 | 分类器 + planner 接入 | P3 | B2（planner）+ trace + fail-open | 新单测(mock) + smoke |
| S13 | page-gen 接入 + 子继承 | P3 | B2（page-gen）+ dispatch 继承 | 新单测(mock) + smoke |
| S14 | E2E-4 落盘执行 | P3 | 批量透传 E2E 通过，回填 §7 | e2e 单跑 |
| GATE-2 | **用户评审** | — | 演示下游链路+定 P4 细节 | — |
| S15 | 内部概念表 + 审核服务 | P4 | concepts + review 服务（mock LLM 单测） | 新单测 + smoke |
| S16 | 审核接入（路由/UI/author） | P4 | review 端点+警告框+author kind/T2 | 新单测 + smoke |
| S17 | E2E-5(B) + R-4 落盘执行 | P4 | 审核+author E2E 通过，回填 §7 | e2e + 真机 |
| S18 | 金标重 bake + 全回归 | P5 | refresh/record + pre-commit + 全 E2E 回填 | pre-commit + e2e 全量 |

> 注：S9 起的下游链路（batch/planner/page-gen）同时影响 desktop 与 server 双模式（见 AGENTS.md「双模式不可互伤」），每个 S9–S14 步骤的汇报里必须写明双模式影响结论。

## 2. 分步明细

### S0 基线（半小时级）

- 做：① `git rev-parse --show-toplevel` + `git branch --show-current` 确认主工作树 dev 且干净（有无关改动先停下问用户）；② 跑基线 `smoke` 并记录结果；③ 确认 `test-cases/test-config.json` 的 `real_llm` 可用（只确认，不阻塞 S1–S7 的 mock 步骤；E2E/真机步骤需要它）。
- 完成标准：基线结果书面记录（全绿最好；若有红，记为“基线红”，后续步骤不为它负责）。

### S1 类型与解析（P0）

- 做：`SkillDefinition` 加顶层 `load`；`file-source.ts` 解析 `load`（非法值整文件 invalid；`description` 按 kind 分岔必填）；`sameDefinition` 含 `load`；`loader.ts` 加 `buildAlwaysSection`（ASCII 序，空表返回空串）。
- 不碰：注册表装配、路由、UI（纯解析层，零行为变化）。
- 新增测试：`file-source` kind 分岔用例（缺席=on-demand、非法值、系统免 description、空 always 块零字节）。
- 完成标准：新测试绿 + smoke 绿；默认态行为零变化（无任何金标扰动）。

### S2 服务层校验（P0）

- 做：`skills-service.ts` kind 分流——create/write/preview 按 kind 校验（系统正文≤1000、无 description；按需沿用）；50 条帽（读用户根计数+本次）；`listSkills` 返回 `kind` + `systemUsage{count,countCap:50,chars,warnChars:20000}`；`overlap.ts` 系统只比 title（描述比较仅按需之间）。
- 新增测试：service kind 分流/上限/用量 + overlap kind 用例。
- 完成标准：新测试绿 + smoke 绿。

### S3 开关文件与路由（P0）

- 做：新建开关存储（`skills-state.json`，缺席=全启用，非法 fail-open 全启用+warn）；路由：列表项加 `kind/enabled`、`reason` 加 `disabled`、创建/覆盖收 `kind`、开关端点（只写状态文件）；**E7 用例按 D1 反转更新**（改断言+注释，不删用例）。
- 新增测试：state 存储单测 + routes kind/enabled/开关单测 + E7 更新。
- 完成标准：新测试绿 + smoke 绿；E7 变更在汇报里单列（设计反转证据）。

### S4 注册表分区 + assembly 过滤（P0，本阶段最关键）

- 做：turn 起点三桶（停用先过滤→按需进 registry→系统进 alwaysList）；`withRuntimeSkills` 只收启用用户按需；assembly entries 取启用内置子集；`activate_skill` 对系统 id/停用 id 的错误文案。
- 新增测试：分区单测（停用=不存在、系统不进 manifest、停用内置无表项）+ **默认态字节零漂移红线**（无系统+全启用时 Run1/RunN/manifest/tools 与现状逐字节一致）。
- 完成标准：新测试绿 + smoke 绿；零漂移红线绿（红了就地修，不许带病进 P1）。

### S5 主 turn 装配（P1）

- 做：`buildSystemPrompt` 拆插入点（BASE 后拼常驻块）；Run1/RunN、`prepareStep`、`mapDirty` 重建走同一插入点。
- 新增测试：插入位置单测 + **闲置按需零漂移红线**（无 Skill 变更两轮 `systemHash` 除动态段一致，`hashAssembly` 口径）+ 常驻同集合同字节。
- 完成标准：新测试绿 + smoke 绿；三红线绿。

### S6 前端列表（P1）

- 做：API 类型（kind/enabled/systemUsage/lastChanged）+ 列表徽标/三态/开关/用量条+最后变更行；开关写状态端点；附带加 G1 的 `data-testid`（列表部分）。
- 双端检查：改共用组件，两端走查（见 AGENTS.md 双套 UI）。
- 新增测试：组件测试（徽标/开关/用量条/三态渲染）。
- 完成标准：组件测试绿 + smoke 绿。

### S7 前端创建流（P1）

- 做：类型先问 modal → 系统表单（名称+正文，无 description，1000 计数+固定警告文案）/ 按需表单（沿用+作用域一句话）→ 校验文案 → 内置危险确认框（含定案 2 原文）；G1 剩余 `data-testid`。
- 新增测试：创建流组件测试（类型切换、超限置灰、危险框文案）。
- 完成标准：组件测试绿 + smoke 绿。

### S8 E2E-1/E2E-2 落盘执行（P1）

- 做：G2 种子扩展（最小够用）→ 写 `e2e/skill-system-*.spec.ts`（E2E-1 称谓回路、E2E-2 语气回路）→ `test.mjs e2e` 单跑 → 回填 4-§7。
- 前置：real_llm 可用；耗时预算各 ~5–8min。
- 完成标准：两条绿（允许按设计内重试/新会话策略调一次，调整回填进设计）；红了先判抖动还是真回退。

### S8b E2E-3落盘执行（P1）

- 做：写 `e2e/skill-system-page.spec.ts`（E2E-3：系统 Skill 要求页尾指纹句 + 正文长度下限 + 图注；停用后新页无指纹）→ 单跑 → 回填 4-§7。
- 前置：real_llm 可用；耗时预算 ~10min；产物页经节点 API 取 HTML 断言。
- 完成标准：E2E-3 绿；图注口径若调整，回填注明。

### GATE-1 用户评审

- 演示：创建两种 Skill、开关、用量条、E2E-1/2/3 跑通。
- 决策：P2/P3 细节是否调整（快照字段形状、分类器输入输出、前移句措辞）；要改先更新设计文档。

### S9 batch 快照写（P2）

- 做：先查 `task-batch.ts` 的版本/migrator 规矩（`_version` 严格校验，`noVersion`/`_version: 2` 都抛错——加字段是否要升版按该文件既有惯例办）；shared `TaskBatchSchema` 加可选 `skillSnapshot{version, always, inherited[], manifest[], manifestVersion}`（GATE-1 定案：inherited 取全集；manifestVersion=清单规范 JSON 的 sha256 前 12 位、只 trace 核对、注释写明；详见 2-§4.1）；`startBatchJob` / `batch-job-tools` / `confirm_plan_build`（learning-prebuild）三条写入链路透传快照（`start_batch` 时刻冻结）。
- 不碰：下游读取（S10 才读；本步只写不读，老 batch 缺字段=无快照，fail-open）。
- 新增测试：schema 单测（新字段 round-trip、老 batch 无字段可读）+ service/tools 透传单测。
- 完成标准：新测试绿 + smoke 绿；shared 改完必须重编 shared（`npm run build -w @knowledge-world/shared`，见 AGENTS.md 大重构坑）。

### S10 下游读拼 A+B1（P2）

- 做：orchestrator / planner-turn / page-gen 按 `batchId` 读快照并拼块（下游 base + 常驻块 + 继承块 B1；**本步不含 B2 分类器**，清单只存不用）；激活协议加前移句（原计划写 batch instructions，落地时修正：run2 无 activate 工具，见 2-§4.2 偏离说明；改 prompt 文案→记入 S18 `refresh` 清单，mock 金标当步重 bake）。
- 新增测试：mock 单测（有/无快照两形态、缺字段 fail-open、拼块位置）。
- 完成标准：新测试绿 + smoke 绿（除已注明预期过期的金标）。

### S11 快照冻结验证（P2）

- 做：冻结单测（batch 创建后改 Skill 文件/开关，重读快照不变）+ 1 个小真机 batch 冒烟（2 页介绍页，沿 42 系口径，只看 completed + 产物正常，不验 Skill 标记——标记是 S14 的事）。
- 完成标准：单测绿 + 真机冒烟 pass；耗时预算 ~10min。

### S12 分类器 + planner 接入（P3）

- 做：新建分类器模块（`agents/skills/subagent-activation/`：prompt 单源头 + 调用封装；输入=任务描述+验收标准+快照 manifest+已继承免判表，输出=JSON 字符串数组，空数组表无需追补，输出封顶 50 token 级，解析失败 fail-open 只带 B1）；planner 仅 Plan 阶段调一次（GATE-1 定案：Review 不调）；trace 记 `planner_skill_activate`（来源 B1/B2）；分类器与 turn 同模型（定案 4）。
- 新增测试：mock 单测（modelOverride 分类器：正常/空/非法输出/超时 fail-open + trace 事件）。
- 完成标准：新测试绿 + smoke 绿。

### S13 page-gen 接入 + 子继承（P3）

- 做：page-gen 主 run 前调分类器，主 run system 从 step0 冻结（含常驻+继承+追补，尾部）；trace 记 `pagegen_skill_activate`；`dispatch_child` 子继承父集合+自己追补；review/explore 只拿 A+B1（预留位注释）。
- 新增测试：mock 单测（冻结位置、step 内 systemHash 不变红线、继承合并、fail-open）。
- 完成标准：新测试绿 + smoke 绿。

### S14 E2E-4 落盘执行（P3）

- 做：G3 轮询 token 接线 → 写 `e2e/skill-batch-passthrough.spec.ts`（E2E-4：标记+trace 任一）→ 单跑 → 回填 4-§7；R-1（86 系 kind 回归）同步跑通。
- 前置：real_llm；耗时预算 ~15–20min；允许 `--grep` 单跑。
- 完成标准：E2E-4 绿 + R-1 绿；“何时使用”措辞若微调，回填进设计。

### GATE-2 用户评审

- 演示：批量透传链路（B1 继承 + B2 追补的 trace 证据）、E2E-4 跑通。
- 决策：P4 审核器细节是否调整（输出节、触发点、T2 话术）；要改先更新设计文档。

### S15 内部概念表 + 审核服务（P4）

- 做：新建 `skills/internal-concepts.ts`（版本化：能力清单/范围、页面约束、存储状态、Skill 机制自身、六影响面定义，见 2-§6.4）+ `reviewSkillDraft` 服务（输出冲突对/歧义/不可执行/影响面）。
- 新增测试：概念表单测（版本号、关键条目存在性）+ 服务单测（mock LLM：四节输出形状、空输入、超长输入截断）。
- 完成标准：新测试绿 + smoke 绿。

### S16 审核接入（P4）

- 做：`POST /api/skills/:userId/review`（保存链路与“检查”按钮共用）+ 前端警告框（冲突对双方名字+坚持保存本次放行）+ skill-authoring：`list_skills` 加 kind/enabled、`save_user_skill` 加 kind 分流、T2 话术（kind 一问+系统过宽警告）、落盘前顺序（dry_run→review→确认）。
- 新增测试：routes 单测 + 组件测试（警告框/放行）+ author mock 用例。
- 完成标准：新测试绿 + smoke 绿。

### S17 E2E-5(B) + R-4 落盘执行（P4）

- 做：E2E-5 全量落盘（A 停用 skill-author 回路 + B 审核警告回路）→ 单跑 → 回填；R-4（author 建系统 Skill 真机）跑通。
- 完成标准：E2E-5 绿 + R-4 绿；撞车样例若调整，回填注明。

### S18 金标重 bake + 全回归（P5）

- 做：① 按 S10 起累计的“预期过期”清单执行 `refresh`（文案级，0 token）与 `record`（结构级，按 AGENTS.md 真机规矩串行、断言全过才写盘）；② `pre-commit` 全绿；③ E2E-1～5 + R-1～R-4 全回归；④ 4-§7 回填表填完；⑤ 设计文档回填所有“实现时微调”备注。
- 完成标准：pre-commit 绿 + E2E 全绿 + 回填表无空 + 设计文档无“初稿措辞”残留。

#### S18 “预期过期”累计清单（S10 起）

- [x] S10 前移句：`SKILL_ACTIVATE_PROTOCOL` 末段 +1 句 ⇒ 全库 real 录制 `prompt_hash` 漂移 + `system-prompt.expected.md` sidecar 漂移（run1 全变）。收口方式：`test:real:refresh` 全量（0 token，行为未变）；若有 transcript 结构红的个案再单独 `record`。mock 侧已当步 bake（canary run1 步 / order S0/S1/S4 / guided-learning run1 基线）。（S18 执行：全量 refresh 165/189；prereq/m6 另单刷收口；L4/V5c/plan-link 为 10-05 前红与 refresh-skip；39/V4b 另见 triage 结论。）
- [x] S16 skill-author 改措：instructions 重写能力边界节 + kind 一问/过宽警告/落盘审核句；save/list 工具 description 加 kind/review 句 ⇒ 含 author run 的 real 录制漂移（prompt 文案级，行为：save 多走审核门）。收口方式：先 `refresh`，author 真机（skill-author-real、R-4）若 transcript 结构红则单独 `record`。（S18 执行：skill-author-real 随全量 refresh 绿，无需单录；R-4 无录制。）

## 3. 附：回滚与风险

- 每步回滚= `git checkout -- <本步文件>` / 删本步新文件 + 重跑 smoke 确认回到上一步状态。S9（shared schema）回滚后必须重编 shared。
- 最大风险点：S4（零漂移红线，红了不许往下走）、S10（前移句改 prompt，引发录制过期是预期的，走 S18）、S14（真机耗时/抖动，预算内允许调一次设计措辞）。
- E2E/真机步骤（S8/S11/S14/S17）依赖 real_llm 与网络；若环境不可用，该步标记阻塞后跳过，不堵 mock 链（S0 已提前确认可用性）。
