/**
 * tool-names.ts — html-authoring 涉及的**工具名常量**（叶子模块，零运行时 import）。
 *
 * 为什么单独拆出来（沿用 `skills/skill-author/tool-names.ts` 的先例）：
 * 装配表（`assembly-table.ts`）要用这些名字做两件事——
 *  ① 校验槽位声明（M13 的 `html-authoring` 槽位）；
 *  ② 组 `writableToolNames` 写白名单。
 * 而 `tools/map-tools.ts` / `tools/html-tools.ts` / `tools/plan-tools.ts` **都不导出**
 * `*_TOOL_NAME` 常量（名字是对象字面量的 key）。若装配表为了取名字去 import 这些工具实现，
 * 会多拉一层依赖（html-tools → explore/review agent → sub-agent specs），平添模块求值环的风险。
 * **名字是数据**，单独放一份，消费方只依赖它。
 *
 * ⚠️ 与工具实现的一致性由测试锁：`html-authoring-slot.test.ts` 断言槽位解析出的 key 序列，
 * `skill-assembly-write-guard.test.ts` 断言白名单数据面。
 */

/** html 链 6 件（`html-authoring` 槽位的装配结果，**序即装配序**）。
 *  P2：审核位由 `review_page` 顶替 `review_animation`。
 *  P1-5：`insert_html` 插在 `edit_html` 之后（同属写工具，相邻便于模型连用）。 */
export const HTML_CHAIN_TOOL_NAMES = [
  "search_html",
  "read_html_range",
  "edit_html",
  "insert_html",
  "explore_html",
  "review_page",
] as const;

/** 留在 BASE 常驻的通用节点读取器（**不在**本槽位，见 D-M13-3）。 */
export const CORE_NODE_READ_TOOL_NAME = "get_node";

/**
 * html-authoring 执行轮的写白名单（runN 只放行这些写工具）。
 *
 * 推导依据（逐件核过 `readOnly`/`mapDirty`，见 `plan/tmp/2026-09-18-m13-baseline.md` §2）：
 *  · `edit_html` / `insert_html` / `review_page` —— html 链里的写工具（`mapDirty: true`）；
 *    其余 3 件 `readOnly: true`，`wrapTool` 先行放行，**不需要**进白名单；
 *  · `create_node` / `update_node` —— 建页与大幅重写（S3/S4 的必要能力）；
 *  · `plan_intro_page` —— 单文件介绍页流程的第一步（`mapDirty: true`）。
 *
 * **刻意不放行**（最小权限，`1.目标.md` §3-6 的收益）：`delete_node` / `move_node` /
 * `merge_nodes` / `add_intermediate_node` / `add_relation` / `update_status` / `update_mastery` /
 * `record_progress` / `set_concept_mastery` / `update_student_profile`。
 * 若真机发现某项是 html 流程的必要能力，**回到本表加项并补 TC**，不得绕过 guard。
 */
export const HTML_AUTHORING_WRITABLE_TOOL_NAMES = [
  "create_node",
  "update_node",
  "plan_intro_page",
  "edit_html",
  "insert_html",
  "review_page",
] as const;
