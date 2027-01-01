/**
 * Phase6 Skill 路径提示词/工具集 hash 稳定性回归测试。
 *
 * 前身：引导式 ON 态录制 hash（c1698a0 时代字节一致断言）。旧 guidedLearning
 * 整组装配已删，ON 态基线作废；本文件重锚到生产 Skill 装配：
 *
 *   run1 = BASE + 双 Skill manifest + 双 Skill 协议 + core/activate_skill 工具集
 *   run2-learning = BASE + learning instructions + core/8 学习工具/3 bridge 工具集
 *
 * 任一 hash 变化 → 最终重录基线漂移，须同步更新本基线并评估录制影响。
 * 录制冻结中：现存 recorded-responses 仍是旧 ON 态 hash，重录前 mismatch 走 mixed 自愈。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeCurrentPromptHash,
  computeCurrentLearningPromptHash,
} from "../test-cases/_runner/run-case.js";

/**
 * Phase6 生产 run1 基线（BASE Phase5 瘦身后 + 三 manifest + 双协议 + run1 工具集）。
 * 改动后需更新此值（并确认是有意的提示词/工具变更）。
 * 2026-09-12 F-R1-9：learning manifest 加确认建页 followup 触发（防 batch 抢确认单）；
 * run1 首改（此前只动 run2），C-S2R/探针需重验选路。
 * 2026-09-12 F-R1-9b/F-R1-12：batch manifest 加学习计划 defer + 终态后继续节；
 * run1 再基线。
 * 2026-09-13 C 第三 Skill：recap 注册进 run1 manifest（末尾 +1 行，前缀字节一致已验证；
 * run2-learning 基线不动）。探针重跑见 validation-loop-log C 节。
 * 2026-09-13 F-R1-8A 学科级例外：learning manifest 描述 +1 句（学科整体恒激活），run1 再基线；
 * run2-learning 基线不动。探针重跑见 validation-loop-log F 节。
 * 2026-09-15 F-L2-2 续学模糊指代：learning manifest 描述加进度追问触发（“上次学到哪了”等），
 * run1 再基线；run2 续学对接节同步加进度追问（F-L2-2 修），run2-learning 再基线。
 * 2026-09-15 I-1 advance 牌子：learning instructions 批量建页节改名+写清双入口分工，run2 再基线。
 *
 * 2026-09-18 M13（大动作阶段第一刀 html-authoring）：**run1 与 run2-learning 两条基线都变**。
 *   · run1：① BASE_SYSTEM_PROMPT 删 6 段 HTML 域提示词（−2 692 字符）；
 *           ② BASE 工具集 25→20（html 链 5 件改槽位懒加载）；
 *           ③ run1 manifest +1 行（html-authoring 注册进表）；
 *           ④ 同窗口摘掉 skill-author 过滤门（基线恢复与生产同参，见 run-case.ts 注释）。
 *   · run2-learning：**只受 ② 影响**（该函数不注册 skill-author、manifest 也不进 run2 system），
 *     旧值 `ca7d9ccf…` 作废。
 *   ⚠️ 设计文档 M13 §5.2-H 曾预测"`:50` 不变（该函数只注册 batch+learning，不碰 html）"——**该预测错误**：
 *      它只看 Skill 注册面，漏了 `createAgentTools` 的 **BASE 工具集**也进 prompt_hash。
 *      本条记录即"实施中纠正文档预测"的凭证。
 * 2026-09-19 绑定漂移修复（bug-update_node-隐式新建页面导致绑定漂移 §12.6 阶段 5）：**两条基线都变**。
 *   · 机制：`computePromptHash`（`test-cases/_runner/recording-model.ts:207-219`）的输入是
 *     `{ systemPrompt, tools: [{name, schema: inputSchema}], guardConfig, loopBreakerConfig }`
 *     —— **工具 inputSchema 进 hash**（description 不进）。
 *   · 本次 `update_node.inputSchema` 新增 `switch_display_page`、`merge_nodes.inputSchema` 新增 `keep_pages`
 *     ⇒ 两条基线都变；`html_filename` / `merge_nodes.description` 的**文字**改动不进本 hash。
 *   · run1：`3a804499…` → `ddd1e028…`；run2-learning：`88f5dc6b…` → `15bb2cf3…`。
 *   ⚠️ **后果（必须知情）**：录制文件的 `prompt_hash` 与当前装配不再匹配 ⇒
 *      `only-cached` 模式会**跳过**这些用例，`mixed-cache-test` 模式下会**打真机并覆盖录制**。
 *      也就是说"工具定义变更 ⇒ 存量录制判失效"这条项目规则被触发，**全量串行重录是待办**：
 *      见 `plan/tmp/2026-09-19-binding-drift-leftovers.md` §1。
 * B3（quiz 整组搬进 Skill）：BASE 文字 −考试规范段（→ quiz instructions）− 速览 quiz 两行
 *   + BASE 工具集 21→19 + run1 manifest +1 行（quiz 注册进表）
 *   ⇒ run1 `22c13dc7…` → `379447f7…`。存量录制再判失效，重录与 B3 同窗口一次收口。
 * 2026-09-29 L3 自检工具下放：主聊天轮 run1 +4 件
 *   （selfcheck_run/archive_page/adopt_page/backfill_binding，挂在 activate_skill 之前）⇒
 *   run1 `379447f7…` → `d8632095…`；run2-learning（有 activeSkill，不接自检）一字不动。
 *   存量录制 header 判死 ⇒ 跑 `test:real:refresh` 一次收口（回放 0 token，只刷 hash + sidecar）。
 * 2026-10-01 内置依赖树工具常驻：BASE +2 件（`get_learning_prerequisites` / `search_knowledge`），
 *   **两条基线都变**；同窗口 BASE_SYSTEM_PROMPT 新增「前置知识必须查内置依赖树（禁止自行推测前置）」一节
 *   ⇒ run1 `d8632095…` → `06489a7a…`；run2-learning `fe99ab56…` → `4729bb2f…`。
 *   动机：前置知识必须由内置依赖树工具给出，禁止 LLM 自行推测（用户明确要求）。
 * 2026-10-02 端到端用例暴露「模型不调用工具」：实测模型宁可用 ask_user 猜前置也不查工具。
 *   强化提示词（加「禁止先猜后问」「第一步就必须调用」+ 反面例子）与工具 description
 *   ⇒ 两条基线都变：run1 `06489a7a…` → `d44d28b9…`；run2 `4729bb2f…` → `e1067b4b…`。
 *   ⚠️ 后果同前：存量录制 `prompt_hash` 判失效 ⇒ `only-cached` 跳过、`mixed-cache-test` 打真机；
 *     待跑 `test:real:refresh`（0 token 回放刷 hash）收口。
 * 2026-10-03 隐式前置探测（契约反转）⇒ `d44d28b9…` → `2cfd11ac…`：run1 侧只受
 *   BASE_SYSTEM_PROMPT 口径反转影响（同 run2 段说明）；工具 schema 未动。
 * 2026-10-10 Skill 重构 S10：SKILL_ACTIVATE_PROTOCOL 末尾加前移句（batch/learning 前移激活）
 *   ⇒ run1 `2cfd11ac…` → `d3a9c502…`；run2-learning 基线不动（协议是 run1 专属）。
 *   存量录制 prompt_hash 漂移 ⇒ S18 refresh 清单收口。
 * 2026-10-10 Skill 重构 S11：前移句收紧（只前移用户自建，点名排除六个内置）
 *   ⇒ run1 `d3a9c502…` → `846b0e93…`；run2-learning 基线不动。
 * 2026-10-11 P4：html-authoring manifest 加"审核"触发词（R-T2 真机暴露选路缺口）
 *   ⇒ run1 `846b0e93…` → `caee1e84…`；run2-learning 基线不动（manifest 不进 run2）。
 * 2026-10-30（V15 软链接）：BASE +1（`create_link_node`）+ create_node/delete_node schema 加参
 *   （prerequisite_names/force）⇒ run1 `caee1e84…` → `490435ae…`；system 文案未动，纯工具结构变化。
 *   存量录制 header 判死 ⇒ 跑 `test:real:refresh`（0 token）收口。
 * 2026-10-30（V15 review C1 名单制）：`delete_node.force` 由 `boolean` 拓为
 *   `boolean | string[]`（名单防间隙多删）⇒ inputSchema 变化 ⇒ run1 `490435ae…` → `d481675d…`。
 *   description 文字改动不进 hash；存量录制 header 判死 ⇒ refresh 收口（sidecar 已含 union，即刷即愈）。
 * 2026-11-04 部署上限：`guard.config.ini` 上调（create_node_limit 30→500、
 *   max_node_count/max_page_count 500→5000）。guardConfig **进 prompt_hash、不进 header_hash**
 *   ⇒ run1 `d481675d…` → `abd4c98b…`。回放判定只看 header_hash（工具名+inputSchema），
 *   本次配置上调**不影响存量录制回放**，无需重录/refresh。
 */
// 交接恢复能力更新 batch Skill manifest，run1 prompt hash 随之变化；旧录制需重验。
// 2026-11-05：batch Skill 更新混合 DAG/主 Agent 节点操作指导，run1 system prompt hash 有意变化；run2-learning 未变。
// 2026-11-06：新增内置物理精讲 Skill 及后台交接提示，run1 manifest 有意变化；旧录制需重验。
// 2026-12-24 V19：节点类型移除 page:exercise + 提示词/工具 schema（node_type enum）有意变化；旧录制需 refresh/重录。
const HISTORICAL_RUN1_HASH = "sha256:e87b75d0971fa4865da923d6ca7e8a6375e8c9c3b5641cd08707cad2edc38140";

/**
 * Phase6 生产 run2-learning 基线（base + learning instructions + 学习/bridge 工具集）。
 * 2026-09-11 F-L2-1：learning instructions 追加### 执行轮防转交空转节（只动 run2 指令，
 * manifest/run1 装配不动，run1 基线保持；最终重录覆盖录制）。
 * 2026-09-11 F-L2-1 v2：执行轮节收敛为无条件首步（首步必调 list，无论新学续学；
 * 条件分支版 R4 复现空转，见 validation-loop-log），基线同步更新。
 * 2026-09-12 F-R1-7：确认接续节加首句预确认直冻（系统学X+页面都建好一次说完；
 * 只动 run2 指令；最终重录覆盖）。注：同日 F-R1-9 改了 run1（manifest 确认触发），
 * run1 基线见 HISTORICAL_RUN1_HASH 处日期注释。
 * 2026-09-12 F-R1-9：已授权同 turn 连调 freeze→confirm（run2）+ manifest 确认触发（run1）。
 * 2026-09-15 F-L2-2 + I-1：run2 续学对接节加进度追问触发 + 批量建页节改名/写清双入口分工，
 * run2-learning 再基线（run1 同步见 HISTORICAL_RUN1_HASH 处日期注释）。
 *
 * 2026-09-18 M13：因 **BASE 工具集 25→20**（html 链改槽位懒加载）重算，见上方 M13 段。
 * 2026-09-19 绑定漂移修复：因 `update_node` / `merge_nodes` 的 **inputSchema 新增参数**重算
 *   （`88f5dc6b…` → `15bb2cf3…`），见上方该日段落与遗留文档 §1。
 * 2026-09-19 §12.12-M3 拆工具：BASE 工具集 20→21（新增 `combine_pages`）+ `merge_nodes` schema 改窄
 *   ⇒ run1 `ddd1e028…` → `e482871f…`；run2-learning `15bb2cf3…` → `e266bb92…`。
 * 2026-09-21 Phase3 重锚：S2 基线改调 `buildSystemPrompt(emptyCtx)`（多了 `## 当前上下文` 空段）
 *   + BASE 字节变（D-M13-9a 推荐模式搬回 +352、T11 介绍页要求段搬出 −456）
 *   + combine_pages description/schema（B-2 形状②）
 *   ⇒ run1 `e482871f…` → `22c13dc7…`；run2-learning `e266bb92…` → `0ec1fdeb…`。
 * B3：run2-learning 不注册 quiz、不进 quiz system，只受 BASE 工具集 21→19 影响
 *   ⇒ `0ec1fdeb…` → `32793742…`。
 * B6 修A（cont-where 查无回落）：只动 run2 instructions（续学对接节 + 执行轮回落句），
 *   run1（BASE+manifest）一字不动 ⇒ run1 基线不变；run2 `32793742…` → `fe99ab56…`。
 *   录制影响：run1 轮回放不受影响；run2 轮 prompt_text 漂移，refresh 可愈（行为未变），
 *   进重录队列与 B3 同窗口收口。
 * 2026-10-01 内置依赖树工具常驻：RUN2 也 +2 件（BASE 变化）+ system prompt 新增前置查询节，
 *   `fe99ab56…` → `4729bb2f…`，见上方 run1 段落说明。
 * 2026-10-02 提示词强化（禁止先猜后问）：`4729bb2f…` → `e1067b4b…`，同上。
 * 2026-10-03 **隐式前置探测（契约反转）**：`e1067b4b…` → `defd9339…`（run1 `d44d28b9…` → `2cfd11ac…`）。
 *   · BASE_SYSTEM_PROMPT：末条口径反转——原「工具查不到时…**不要顺手编一条前置**」
 *     改为「如实告知未收录，**然后按你自己的判断给出前置**并继续推进（须说明是推断、非依赖树结论）」，
 *     并补一句引导式学习场景"先查图再建计划、用户不会主动说先学什么"。
 *   · LEARNING_SKILL.instructions：新增「### 前置知识必须查内置依赖树（隐式探测，用户不会主动问）」一节
 *     （图里有→以图为准；图里没有→声明未收录后自推；图里零前置→基础节点不得编造；递归展开）。
 *   · `get_learning_prerequisites` 未命中分支与 `NO_GRAPH_MSG` 同样反转（删「不要推测」）。
 *   · 工具 **inputSchema 未变** ⇒ 只有 system prompt 变（本 hash 含 system + 工具 schema）。
 *   动机：内置依赖树并非全学科覆盖，图外的知识点若禁止推断会把用户挡回去（用户明确要求）。
 *   ⚠️ 后果同前：存量录制 `prompt_text_hash` 漂移 ⇒ 待跑 `test:real:refresh`（0 token）收口。
 * 2026-10-03 追加一句（图外知识点仍须给前置，防"改写目标后留空"）⇒ run2 `defd9339…` → `3d0c2516…`；
 *   run1 不受影响（该句在 LEARNING_SKILL.instructions，不进 run1 的 BASE+manifest）。
 * 2026-10-30（V15 软链接）：BASE +1（`create_link_node`）+ create_node/delete_node schema 加参
 *   ⇒ run2 `3d0c2516…` → `d162e407…`。system 文案未动，纯工具结构变化，refresh 可愈。
 * 2026-10-30（V15 review C1 名单制）：`delete_node.force` union 化（同 run1 说明）
 *   ⇒ run2 `d162e407…` → `615d6144…`，refresh 可愈。
 * 2026-11-04 部署上限（guard.config.ini 上调，同 run1 说明）⇒ run2 `615d6144…` → `6842466b…`。
 *   guardConfig 只进 prompt_hash ⇒ 回放（header_hash）不受影响。
 */
// 2026-11-06：学习计划建页及冻结工具增加物理精讲纲要参数，工具 schema 有意变化；旧录制需重验。
// 2026-11-07：确认和预构建工具增加 physics_groups 板块归属，工具 schema 有意变化。
// 2026-12-24 V19：BASE 节点类型说明 + 工具 schema（node_type enum 去掉 page:exercise）有意变化，旧录制需 refresh/重录。
// 2027-01-01：create_learning_plan 区分待检查前置与非必需的已有经验；仅学习工具 schema 变化。
const HISTORICAL_LEARNING_HASH = "sha256:565ffe921901929c8aee4815a14cb202f6efe0c10da303bc6ef63151be7704a1";

describe("Phase6 Skill 装配 hash 稳定性", () => {
  it("run1 生产装配复现基线 hash", async () => {
    assert.equal(
      await computeCurrentPromptHash("hash-check-user", "/tmp/hash-check-nonexistent"),
      HISTORICAL_RUN1_HASH,
      "run1 系统/工具集必须与基线字节一致，否则最终重录基线漂移",
    );
  });

  it("run2-learning 装配复现基线 hash", async () => {
    assert.equal(
      await computeCurrentLearningPromptHash("hash-check-user", "/tmp/hash-check-nonexistent"),
      HISTORICAL_LEARNING_HASH,
      "run2-learning 系统/工具集必须与基线字节一致，否则学习装配静默漂移",
    );
  });

  it("run1 与 run2-learning 装配不同（懒加载确实区分了工具集）", async () => {
    const run1 = await computeCurrentPromptHash("hash-check-user", "/tmp/hash-check-nonexistent");
    const learning = await computeCurrentLearningPromptHash("hash-check-user", "/tmp/hash-check-nonexistent");
    assert.notEqual(run1, learning, "两 run 装配应不同（渐进披露）");
  });
});
