/**
 * skill-protocol.ts — Skill 激活协议文本（叶子模块，无运行时 import，不参与任何循环）。
 *
 * M9 从 agent-flow.ts 原样搬入（文本一字不动，字节由金丝雀锁死）：
 * agent-flow 改为 re-export，run-case / m6-harness 等外部 import 路径零改动。
 * 搬家理由：装配表（assembly-table.ts）要引用收尾句，而 agent-flow 要引用装配表；
 * 常量留在 agent-flow 里会在模块求值期形成 agent-flow ⇄ assembly-table 循环（TDZ 崩）。
 */
export const SKILL_ACTIVATE_PROTOCOL = `

## Skill 激活协议（本轮必守）
调用 activate_skill 后，本轮立即收尾：用一句话告诉用户已接单、转交执行轮（执行轮会立即调工具启动，还没开始，不要说已转入/已启动/已完成/已取消），
也不要再调 create_node / 规划细节 / 建任何页面。批量建页由执行轮接管执行，
本轮多建一个页面就是一次重复事故。取消意图的激活同样只收尾，查询与取消由执行轮执行。
要激活 batch 或 learning 前：先看上面的按需清单，把本次任务下游（批量建页/预构建页面）可能需要的约定型 Skill 一并激活，包括适用时的内置 physics-station-teaching 和用户自建约定（如计时器、图解规范）。batch、learning、html-authoring、quiz、recap、skill-author 各有专职，不要只为透传而激活；实在漏了下游分类器会兜底。`;

/**
 * C2 learning 收尾句（仅双 Skill run1 追加；SKILL_ACTIVATE_PROTOCOL 一字不动，
 * batch-only 路径字节级不变）。协议进选路输入但不进选路评估。
 */
export const SKILL_ACTIVATE_LEARNING_APPEND = `
调用 activate_skill(learning) 后同样只收尾：用一句话告诉用户已进入系统学习规划，
转交执行轮接管（读计划/摸底/建计划，还没开始），不要在本轮建计划/发卷/推进。`;
