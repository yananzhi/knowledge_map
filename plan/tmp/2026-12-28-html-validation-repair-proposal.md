# HTML 校验修复闭环：方案与隔离实验

## Context

用户要求为已复现的三个问题提出方案并实验验证：强制页面审核不能吞掉 data-viz-intent 要求；后置校验必须真正驱动修复；同页多次编辑不能重复检查。本次交付为可审阅方案与隔离原型，不直接修改业务实现。

现场与基线：data/logs/viz-intent-diagnosis/diagnosis.md。主工作树 dev，Node v20.19.1。用户页面和配置保持原样，实验使用隔离数据与页面副本。

## 改动清单与关键文件

1. **独立声明要求**：html-authoring/variants.ts 的 visual-self-check 不再与 always-review 互斥。visual_review_mode=auto/always 时必须声明 data-viz-intent、data-viz-kind；review_animation_mode=always 另行要求 review_page，两条规则同时注入且各自只出现一次。off 档不要求 intent。未传 visual_review_mode 按实际配置默认 auto 处理，避免生成默认值与校验默认值不一致。检查与提示词未来共用同一配置归一化函数。
2. **结构校验专用编排**：从 agent-flow.ts 后处理块提取 validateAndRepairHtml。正常页面写操作结束后，逐文件进行 Chromium 校验。失败才启动有 search_html/read_html_range/edit_html 的受限修复调用；传具体节点、文件、错误和“最小修改”边界，不重放建页/地图操作。最多 2 个修复回合，每回合最多 6 个模型 step；修后强制 Chromium 复验。子模型说成功不能替代复验；无内容变化立即停止；取消立即传播；浏览器不可用只报未检查，不让模型修页面。正式接线应复用现有 read/edit 工具和 observation、锁、quiz guard。
3. **同一 turn 内去重**：updatedNodes 先 Set 去重，再用 findPrimaryHtmlFile 按显示页绑定解析目标文件。校验缓存键为节点+解析后的绝对文件路径+完整 HTML 内容指纹，仅在当前 turn 有效。6 次编辑同页终态只检查一次；修复改变了内容必须复验。视觉修复发生在结构检查之后时，按指纹再确认最终版本，未变化命中缓存。不能把不同文件/下一个 turn 的检查永久跳过。
4. **结果与展示**：处理中发阶段进度，不立即把中间失败当最终红色错误。修复成功清理旧 _validation.json，报告已修复；达到上限仍失败则保存最终报告并显示未通过，正常 done 与 HTML 校验结果分别表达。前端按 turn+node+file+检查来源更新状态，成功清除该来源旧错误，HTML 与视觉报告互不覆盖，不再只追加字符串。同一文件的多个真实问题仍分别保留。

正式落地涉及 agent-flow.ts、html-authoring/variants.ts、独立校验编排模块、transport/SSE 结果类型及 ChatPanel；HTTP 和 IPC 共用后端编排。data-viz-intent 属于 HTML 属性，不改 node/map/config/mastery schema。本方案不新增持久化数据字段。

## 执行顺序

用户请求 → 原有建页/编辑工具 → 按最终文件版本去重 → 结构检查 → 失败则受限编辑 → 结构复验（最多 2 回合）→ 视觉审核 → 若视觉修改文件则检查新版本 → 保存终态报告 → 完成事件。

失败报告必须诚实区分：页面未通过 / 浏览器未执行 / 修复模型不可用 / 用户取消。用户取消不能被当成普通检查失败吞掉。

## 端到端验收与实验边界（实现前定义）

纯后端原型使用真实 Chromium 与至少一次真实 LLM 修复；不以模型报告作为通过依据。正式落地后应按 src/test-cases + src/test-real/runRealCaseAndSaveOnPass 保存用例/回放，UI 状态另外用 Playwright 真后端真 LLM 覆盖。

| 用例 | 主流程与断言 | 验到哪 / 不验哪 |
| --- | --- | --- |
| P0-A 开关组合 | review=always + visual=auto/always 两项要求同时存在；visual=off 时不要求 intent；缺省按 auto | 验条件拼装，不证明任意 LLM 永不漏写 |
| P0-B 新建与补漏 | 建一个 SVG 页面，故意漏 intent；检查失败→真实模型 search/read→edit→Chromium 通过；标题和 SVG 保留，清除旧错误报告 | 验修复闭环；初始缺陷注入是确定性的，不要求模型随机漏写 |
| P0-C 聊天修改已有页 | 同页连续编辑 6 次标题，保持图形缺声明；初检 1 次、真实修复后复验 1 次；done 之前结束；原页绑定不变 | 验实际后处理接线与去重，不验任意聊天选路 |
| P0-D 关闭与失效 | 关闭 visual 后同页不再触发 intent 修复；删除目标页后跳过，不重建；下一 turn 开启后重新检查 | 验开→生效→关/删除→失效回路；不改真实用户配置 |
| P0-E 未修好 | 模型只说已修复但不改文件，立即终止且报告 remaining；每轮确实改但仍错时最多 2 次，不能假通过 | 故障注入确定性，不消耗无意义真实模型请求 |
| P0-F 基础设施与取消 | 浏览器 unavailable 不调修复；已取消不调模型；修复过程中取消停止后续检查 | 使用依赖注入检验控制逻辑，浏览器主流程另有真机覆盖 |
| P0-G 缓存边界 | 同文件同版本重入不重复；改内容后复验；两个文件分别检查；下一 turn 重新检查 | 验缓存作用域，正式跨会话并发/锁仍需落地时补集成验收 |
| P1-H UI 最终态 | 第一次失败、成功修复、再次失败只保留最新一份对应来源报告；移动端/桌面端均可见 | 本次可用纯状态原型验证，正式 UI Playwright 尚不由原型替代 |

## 验证步骤

1. 运行旧实现复现，确认 baseline 是“无自动修复、同页写 N 次报 N 次”。
2. 在 data/logs/viz-intent-proposal 下实现隔离原型；只在实验构建里替换后置块与条件段，业务源码不写回。
3. 运行配置矩阵、真实 Chromium、真实 LLM 的创建与编辑修复；保留全部输出与工具序列。
4. 跑上限/无变化/浏览器缺失/取消/关闭/删除/缓存边界对照。
5. 把实际结果、模型调用数、检查次数和限制回填本文件；区分通过、失败、未覆盖，原型可行不等于正式实现已交付。

## 实验结果（2026-12-28）

隔离原型脚本和日志：`data/logs/viz-intent-proposal/experiment.mjs`、`boundary.log`、`live.log`。运行 Node v20.19.1，补缺项的真实模型使用桌面已有 GLM-5.3-Flash 连接；原页面只读并逐字比对，编辑目标是本地副本。

| 实验 | 结果 |
| --- | --- |
| 两种生成模式 × 3 种页面审核模式 × 4 种视觉模式/缺省值 | **24 组通过**。always 审核块存在时，视觉 auto/always 的 intent 要求同时存在；visual off 不要求；缺省按 auto。 |
| 真 Chromium 检出缺项 → 真实 LLM 读写 → 再检查 | **通过**。页面创建后 1 次检查发现缺项，真实修复模型调用 search_html ×2、read_html_range、edit_html，随后第二次 Chromium 检查通过。最终状态 fixed、无 validation warning、旧 `_validation.json` 已删除，结果在 done 前确定。页面标题、两块 SVG 和其他正文仍在。 |
| 同一主流程检查缓存：同节点/同文件/同内容重入 | **通过**。修复后终态重新读入返回 cache hit；初次失败页面的修复前 hash 不复用。 |
| 六次聊天编辑真实接线 | **通过（2026-12-28 复测）**。从正常 run1 激活 `html-authoring` 并委托到 run2，六次 search/read/edit 均成功，更新列表含同一节点六次；每次写入之后都继续按真实 turn store 读取/观察。检查 hook 在本次 loader 原型中被两处调用：首次真实 Chromium 检查 1 次，后续相同文件 hash 命中 cache 1 次（即 **1 次实际初检**）。源页面副本本来缺 intent，因此该次检查调真实 LLM 修复 1 次并成功编辑，之后重新 Chromium 检查通过；这是内容 hash 改变后的必要复验，不属于六次主编辑造成的重复初检。最终报告 fixed、无 warning，done 在报告之后。原始用户页面逐字比对未变。 |
| 边界注入，同内容六条待检查记录 | **通过**。按 nodeId 去重后初检 1 次；改文件后 hash 变动再检 1 次；新 turn 不共享缓存，重新检查。 |
| 模型声称修复但没有改文件 | **通过**。仍报 remaining；没有假通过；同内容重复输入命中终态缓存。 |
| 连续修复仍失败 | **通过**。2 次修复上限、3 次 Chromium 检查（初检 + 每次修后各一次），最终 remaining。 |
| 浏览器不可用 / turn 在修复前取消 / 修复过程中取消 | **通过**。不可用时不调修复；取消分别是 0 次和 1 次初检并立即停止，取消不被吞成普通 failure。 |
| visual off / 删除节点 / 两节点分别处理 | **通过**。off 不要求 intent/不调修复且清理旧 report；删掉节点后跳过且不重建；两个独立节点共检查 2 次。 |
| 前端报告状态原型 | **状态 reducer 边界通过**：重复同来源报告合并，HTML 成功清除本来源，视觉来源保留。桌面/移动 UI 未接入、未做 Playwright。 |

### 对方案的修订

实验暴露了两个实现注意项：

1. **不要用 turn 进程内的全局 repair cache 记修复次数。** 前一版诊断原型的 `roundsByFile` 会让同一 turn 里后续文件修改也被旧回合数占用。正式方案改成 `repairCount` 属于单次 `inspect` 状态机；每次由后续写操作显式请求“重新检查当前主 HTML”，每次检查独立最多修 2 轮。内容 hash cache 只用来合并重复的相同版本成功报告，不保存跨后续写入的预算。
2. **修复器须承接页面节点真实 `node_type` 守卫。** 隔离原型调用了现有子 agent 的 FS observation 与 edit 工具，但其临时节点是普通 page:intro。正式封装应从 node.json 读取 quiz 类型并用现有 edit guard；特别是 `page:quiz` 仅报告/按既有审核边界处理，不能套用普通教学页的属性自动修复。

总判断：三项方案关键机制均有原型证据；正常 run1→run2 委托链的六次页面写入补测也已通过。**这仍不是正式实现或正式集成测试验收**：实验 loader 在进程内替换了后置校验/提示词条件，主 Agent 工具顺序由 mock LLM 驱动，属性修复使用用户指定的 huanwel-chatgpt `gpt-6.1-sol` 真实 LLM 连接。正式实现仍需把机制落到源码后按项目要求添加/运行真实集成验收。本实验没有修改 packages/scripts 源码，也没有写回桌面配置或用户页面。原型有些静态引用类型问题来自现存模块检查错误；此临时脚本不是正式模块，不能用这次原型的编译结果替代项目编译验收。

### 对“真实主流程”的措辞澄清

本实验运行实际 executeAgentFlow/文件读写工具，并通过正常 run1 激活 html-authoring、run2 执行的委托路径共享 observation store。实验 loader 仅在进程内替换后置校验块和提示词条件。主 Agent 工具顺序由 mock LLM 驱动，缺属性修复器指定并使用真实 huanwel-chatgpt `gpt-6.1-sol`（`api.huanvel.com` 返回 HTTP 200，SSE 响应 `has_error=false`，修复工具实际执行 search/read/edit）；真实 Chromium 执行结构检查。六次写入全部成功；六次写后仅一次初检，修复内容变更后另一次复验，报告早于 done。它不是完整 UI 入口、真实 LLM 自主决策的端到端测试。原始用户页面/配置保持未改。
