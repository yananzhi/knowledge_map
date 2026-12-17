/**
 * Batch Skill 定义（B3a）。
 *
 * 长程批量能力的 Cognitive Policy：何时用、怎么分解、验收怎么写、怎么协作。
 * 确定性执行仍归 Batch Engine（orchestrator/TaskGraph/子 agent），本文件只描述。
 * 注意：经 skills loader 注册后由 LLM 按需激活；B3a 只做定义 + run1 接线。
 */

import type { SkillDefinition } from "../types.js";
import {
  DIFFICULTY_ASK_USER_OPTIONS,
  DIFFICULTY_ASK_USER_QUESTION,
} from "../quiz/difficulty.js";

export const BATCH_SKILL_NAME = "batch";

export const BATCH_SKILL: SkillDefinition = {
  manifest: {
    name: BATCH_SKILL_NAME,
    description: "后台编排多页面或包含页面与节点整理的长程任务（3 个以上页面，或用户明确要求批量/全量建页）。planner 可在同一依赖图中安排页面生成和主 Agent 节点操作。用户说停下/取消批量任务或确认并继续等待处理的批次时同样激活（取消走查询-取消链路；停动画/停音乐等非批量“停下”不激活）。有学习计划上下文的建页走 learning Skill。",
    version: 1,
  },
  instructions: [
    "## Batch Skill 使用说明",
    "### 何时用",
    "用户要一次生成多个页面（3 个以上），或明确说“批量”“全量建页”“把页面都建好”时用。单个页面、单道题、闲聊不要用。",
    "### 怎么分解（一页一 TaskNode）",
    "一个概念的一个页面就是一个 TaskNode：intro/exercise/quiz 各自独立，可并行、可单独失败重试。",
    "用 dependsOn 描述拓扑先后（如主页先建，子页 dependsOn 主页）；无依赖的不写 dependsOn，直接并行。",
    "### 页面与节点操作混合的请求",
    "用户同一请求还要求创建引用、移动、删除或其他地图操作时，start_batch 必须覆盖全部原始要求。服务端会把用户本轮完整原文附在摘要后；它是任务范围的权威来源。",
    "节点操作分别使用 create_link_node、move_node、delete_node；每项写成独立 type=\"main-agent\" 任务，只执行一个工具操作，并按页面交付依赖串接。",
    "不得把移动/引用/删除删出批次、改写成‘由主对话负责’，也不得在后台批次启动后由当前聊天轮并行执行同一写操作。让 planner 将页面任务与 type=main-agent 的单工具交接任务放进同一 DAG，并用 dependsOn 表达前置页面交付。",
    "分解约定（todo 风格写进 spec.description，不新增工具）：把待建页面列成 checklist，每项一句话可验证。",
    "### 批量出题先问难度（缺难度信号时，start_batch 之前）",
    "用户要批量出练习题/测验卷、又没说要什么难度时，**先调 ask_user 问难度再 start_batch**，不要默认按「简单」出题。",
    `question="${DIFFICULTY_ASK_USER_QUESTION}"，options=${JSON.stringify(DIFFICULTY_ASK_USER_OPTIONS)}。`,
    "已有难度信号（说了简单/中等/难、要考推理、要应用题、给了年级或学段）就直接 start_batch，不要多问一轮。",
    "拿到答案后**把难度写进 start_batch 的 user_request**（如「…，难度=中等」「…，四级都要」）："
      + "planner 靠这句话给每个题页任务填 inputs.constraints.difficulty，不写进去 planner 只能猜，猜出来的就是简单题。",
    "拆解约定：用户选单档 → 该主题出 1 个题页；用户选「四级都要」或没选 → 每个主题拆 4 个题页，"
      + "node_id 用 {概念slug}-exercise-basic / {概念slug}-exercise-intermediate / {概念slug}-exercise-advanced / {概念slug}-exercise-challenge，"
      + "每个都填 constraints.node_type=\"page:exercise\" 与对应的 constraints.difficulty，难度逐页递增。",
    "### acceptance 写法",
    "每条 acceptanceCriteria 必须具体可验证（如“页面覆盖勾股定理证明”），禁止写“跳转到 X 页”（页面跑在 iframe 沙箱，无跨页接口）。",
    "### 协作（start→query→收尾）",
    "调 start_batch 启动（立返 batch_id，后台执行），再用 query_batch 轮询 status 到 completed/failed。",
    "“先分解再执行”的分解由后台 planner turn 做：你不得在聊天里自己列计划/分任务/写 node 清单——看到多主题目标直接调 start_batch（user_request 写批量摘要；服务端同时附上本轮用户原话），规划细节一律不展开，在聊天里展开规划等于没干活。",
    "启动后先回用户一句“已在后台生成”，不要干等。失败任务不阻塞整体，收尾时汇总失败清单给用户。",
    "启动类动作必须当轮调工具执行，禁止只收尾不调工具：“已转入后台/已启动”只能在调完 start_batch 之后说，之前只能说“已接单，转交下一阶段”。",
    "你是执行轮（batch 链没有下一阶段）：run1 说的“转交执行轮/转交下一阶段”指的就是你，不要再转交。首轮必须先调工具再说话，只列清单不调工具等于没干活。",
    "### 终态后继续（F-R1-12：防终态静默重开）",
    "批次交接等待删除引用确认时：先 query_batch 获取 confirmationQuestion；原样以此问题调用 ask_user，options 必须为 [\"确认删除\", \"取消\"]、单选。只有用户选择确认删除，才调 resume_batch_handoff（batch_id、task_id）；取消、跳过或超时均不可恢复。禁止把普通文字当作 ask_user 的确认结果。",
    "交接结果不明或需要其他人工处理时：先 query_batch 获取 manualResolutionQuestion，要求用户先人工核对全部操作及副作用；原样以此问题调用 ask_user，options 必须为 [\"确认已人工完成\", \"取消\"]、单选。仅用户确认已人工完成后才调 resume_batch_handoff；不得替用户核对或伪称操作成功。",
    "用户在批次终态后说继续/接着来：禁止凭空调 start_batch（无 list/query grounding 的 start 一律视为违规操作）；先调 list_batches + query_batch 核对（只查不建）；completed→汇报已完成及页数，问用户还要建什么，不静默重开全量；failed→报失败清单 + 问是否重建（重建走### 重建节）；running→报进度。",
    "### 重建（用户明确要求时最高优先）",
    "用户说重建/恢复/重新生成/再建一次被取消的任务时：直接调小批量 start_batch（单页请求），不要重开全量，不要先查状态论证“无需重建”——failed 正是重建的理由，不是拒绝的理由。",
    "即使刚调过 list/query，查完必须接着调 start_batch，只查不建等于没干活。",
    "### 停止/取消（只读验证在先，禁止口头承诺）",
    "用户说停下/取消批量任务时：先调 list_batches 找当前活跃 batch（本会话最新非终态优先；"
    + "本会话没有则回退用户全局最新非终态，执行时必须声明用的哪个 batch_id），再调 query_batch 核对 status。"
    + "list 为空时不要靠猜：加调一次 list_batches(only_active=false) 看最近终态，"
    + "completed→说已完成（以该次查询为准），failed→说既有失败状态；两个列表都空才说没有批量任务。"
    + "最近终态 batch 的状态以工具查询为准表述，不得编造细节。",
    "非终态→调 cancel_batch，文案必须与工具返回一致（如实报已取消任务数）。终态（already_terminal）→"
    + "按实际转述：completed 说“已在你说话前完成，无需取消”，failed 说既有失败状态，禁止说成被本次停下。",
    "没有非终态 batch→如实说没有运行中的批量任务，零状态变更。多个 running 并存且指代不明→调 ask_user 让用户单选（选项列 batch_id+状态+更新时间），禁止静默只停一个却声称全停。",
    "取消后重建一律走上面的### 重建节，不要走下面的终态转述。涉及批量任务状态变更（含 start_batch 启动、cancel_batch 取消）必须先调工具执行/验证，禁止在未调工具时声称已停止/已取消/已完成/已启动；取消后重建不得先确认，直接调小批量 start_batch。",
  ].join("\n"),
  // M11-D1：声明式工具装配（激活后载 batch 后台任务句柄 4 件）。
  // 槽位名 → 工厂的绑定见 skills/tool-slots.ts；加 Skill 不再改主循环。
  toolGroups: ["batch-job"],
};
