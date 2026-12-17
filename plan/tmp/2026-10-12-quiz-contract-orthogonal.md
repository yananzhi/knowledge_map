# 正交场景设计：题页结构契约入口校验

- 日期：2026-10-12 ｜ 对应修复方案：`plan/tmp/2026-10-12-quiz-exercise-contract-fix-plan.md`
- 缺陷：`page:quiz` / `page:exercise` 正文零 `data-q-id` 也能落盘（线上练习页事故）

## 维度（相互独立，不可合并）

### D1 写入入口（4 档，子 agent edit_html 已有守卫作对照，不在本次改动内）

| 入口 | 现状 | 本次动作 |
|---|---|---|
| 主链路 `create_node`（`tools/map-tools.ts:224`） | 无校验 | 加 |
| 主链路 `update_node`（`tools/map-tools.ts:707`） | 无校验 | 加 |
| page-gen `create_node` wrapper（`sub-agent/page-gen-spec.ts:382`） | 只纠正 node_type | 加 |
| 主链路 `edit_html`（`tools/html-tools.ts:466后`） | 无守卫 | 加 parity |
| 子 agent `edit_html` | 已有 override 守卫 | 不动（对照） |
| page-gen `edit_html`（精简版，注释称"非改 quiz"故意不含守卫） | 无 | 不动（只改其 create 口；edit 口改坏的风险由主链路 parity 的同构逻辑未来覆盖，见 honest boundary） |

### D2 节点体裁（触发 × 不触发）

- 触发：`page:quiz`、`page:exercise`
- 不触发：`page:intro`、`knowledge`、`page:other`、`page:reference` 等一切其他值
- `update_node` 的 effective type = `args.node_type ?? 磁盘现存 node_type`（含"intro 页改体裁为 exercise + 坏正文"这一转移态）

### D3 正文形态

1. 零 `data-q-id`（线上复现体，附带 body 覆盖 `checkAnswers`）
2. 零 `data-q-id`（不覆盖任何函数——纯结构缺失，测两条拒绝文案分支都可达）
3. 合规题页：单选＋多选＋填空（有 `data-answer`）
4. 合规题页：开放问答题无 `data-answer`（合法设计，必须放行——校验只认 `data-q-id` 存在性）
5. 非题页任意 html（含恰好出现 `class="q"` 等巧合文本，但体裁非题页→放行）

### D4 包裹层级（负维度：约束实现，不产用例数，只产 1 个防误报用例）

- 校验永远跑在 `args.html`（body fragment）上，禁止跑包裹后文档：
  `buildHtmlDocument` 注入的 head JS 含 9 处 `'[data-q-id]'` 字符串字面量，naive 计数必误报。
- 防误报用例：对包裹后文档计数 == 对正文 fragment 计数。

### D5 空/边界输入

- 无 `html` 参数的 `create_node` / 纯元数据 `update_node` → 不触发（`args.html` 缺席/空串不校验）
- 单题页（恰 1 个 `data-q-id`）→ 放行（阈值 ≥1 的下界）
- 同一拒绝调用执行两次 → 仍拒绝且无落盘/无半状态（幂等：拒绝路径零副作用，天然成立，1 个用例锁定）

### D6 拒绝可执行性（错误路径维度）

- `display` 必须同时含：病因（`data-q-id` / 被覆盖函数名）＋恢复指引（按题页规范重出；无规范先 `activate_skill(quiz)`）。
- 文本断言锁定措辞，防止未来改成一句含糊的"校验失败"导致模型无法自救。

## 用例映射（17 个，覆盖全部维度×高风险）

纯函数（`quiz-guard.test.ts` 追加）：T1 计数=0（复现体）／T2 计数=N（合规）／T3 包裹后文档计数==正文计数／
T4 `validateQuizBodyHtml` 返回 `{ok:false, questionCount:0, overridden:["checkAnswers"]}`。
集成（新文件 `tools/map-tools-quiz-contract.test.ts`）：I1 create exercise 坏→拒＋无落盘／I2 create quiz 坏→拒／
I3 update exercise 坏→拒＋原文件字节不变／I4 intro 改体裁 exercise＋坏正文→拒／
I5 page-gen wrapper 坏→拒／I6 主 edit_html 在 quiz 节点覆盖核心函数→拒。
对照（同文件）：C1 合规 quiz 创建成功／C2 intro 任意 html 成功／C3 开放题（无 data-answer）成功／
C4 纯元数据 update 成功／C5 主 edit_html 在题页改 CSS 成功／C6 主 edit_html 在非题页覆盖函数成功／
C7 同一拒绝调两次仍拒绝且无落盘。

高风险覆盖检查：状态转移→I4／异常路径→I1-I6＋D6／空初始→D5／幂等→C7／边界→单题＋零题／类型安全→实现_HAND（无 any，见评审）。
RACE/并发：本改动零共享可变状态、无时序依赖——经分析无 race 维度（评审子代理若不服可加用例打脸）。
