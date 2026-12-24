/**
 * internal-concepts.ts — 内部概念表（重构 S15，R8）。
 *
 * 给 Skill 审核器 LLM 看的 cheat sheet：系统能力、页面约束、存储语义、
 * Skill 机制、影响面。代码单一源头，版本化；审核 prompt 与 skill-author 共引；
 * 改表即改审核口径，版本号进 trace（见 review 调用方）。
 *
 * 维护规矩：条目写"审核用得上的事实"，不抄全文（工具穷举以 tool-order 锁与
 * canary 为准）；工具集变更时同步改对应条目并 +1 版本号。
 */

/** 概念表版本（改任一条目即 +1；审核 trace 里记此号）。 */
export const INTERNAL_CONCEPTS_VERSION = 1;

export type InternalConceptCategory =
  | "capability" // 能力清单：谁手里有什么工具
  | "page" // 页面约束：体裁/沙箱/公式
  | "storage" // 存储与状态
  | "mechanism" // Skill 机制自身
  | "surface"; // 影响面定义

export interface InternalConcept {
  /** 稳定 id（`类别.序号-slug`，改定义不改 id，删条目 id 永不复用）。 */
  readonly id: string;
  readonly category: InternalConceptCategory;
  /** 词条名（审核 prompt 里可引用的短语）。 */
  readonly term: string;
  /** 定义（1–3 句，只写事实）。 */
  readonly definition: string;
}

export const INTERNAL_CONCEPTS: ReadonlyArray<InternalConcept> = [
  // ---- 能力清单：谁手里有什么工具、谁没有谁 ----
  {
    id: "capability.01-main-turn",
    category: "capability",
    term: "主 turn 工具集（BASE）",
    definition:
      "主 turn 常驻：地图组（建/改/删/移/并节点、关系、中间节点）、画像组（读写画像、设掌握度）、知识组（查依赖树、搜知识）、ask_user 追问、自检 4 件（仅 run1）。activate_skill 挂末位。",
  },
  {
    id: "capability.02-slot-loading",
    category: "capability",
    term: "槽位懒加载（谁没有谁）",
    definition:
      "BASE 里没有 batch 4 件、learning 8+3 件、quiz 2 件、html 链 5 件：它们只在对应 Skill 的执行轮经槽位载入。在 run1 里让模型调这些工具等于让它调不存在的工具。",
  },
  {
    id: "capability.03-batch-run",
    category: "capability",
    term: "batch 执行轮",
    definition:
      "只有 start/query/cancel/list 4 个 batch 句柄，没有 activate_skill（链到此为止）。它的活是起批量 + 轮询 + 收尾，不直接建页。",
  },
  {
    id: "capability.04-learning-run",
    category: "capability",
    term: "learning 执行轮",
    definition:
      "有 8 学习工具 + freeze/list/confirm 3 bridge 工具，且保留 activate_skill（可再激活 batch 进预构建）。计划确认在聊天里做，不在工具里做。",
  },
  {
    id: "capability.05-planner",
    category: "capability",
    term: "planner（批量编排）",
    definition:
      "只有 7 个编排工具（读树/写 spec/重试/派发/读报告/委派深审/收尾），看不到任何 HTML，只看任务树和结构化报告。让 planner 直接写页面内容或读 HTML 做不到。",
  },
  {
    id: "capability.06-page-gen",
    category: "capability",
    term: "page-gen（建页子 agent）",
    definition:
      "只有 7 件：search_html、read_html_range、edit_html、self_check、dispatch_child（派 animation-gen）、get_node、create_node。没有 batch/learning/quiz 工具，没有 ask_user，不能向用户追问，只能按 spec 把页建出来。",
  },
  {
    id: "capability.07-file-skill-run",
    category: "capability",
    term: "文件 Skill 执行轮",
    definition:
      "用户自建按需 Skill 的执行轮 = BASE 工具 + Skill 正文 + activate_skill（可升级到工序型 Skill）。它能直接建页改页，不经过批量；批量里需要它的约定要靠 B1 继承或 B2 追补透传。",
  },
  // ---- 页面约束 ----
  {
    id: "page.01-node-types",
    category: "page",
    term: "node_type 全集",
    definition:
      "knowledge（知识容器）与 6 种页：page:intro 讲解、page:quiz 测验/练习、page:review 复习、page:reference 资料、page:wrongbook 错题本、page:other 其它。不存在其它体裁（page:exercise 已并入 page:quiz），编造体裁名建页会被拒绝。",
  },
  {
    id: "page.02-iframe-actions",
    category: "page",
    term: "iframe 沙箱 4 动作",
    definition:
      "页面跑在 iframe 沙箱里，只认 4 个 postMessage 动作：open_help_page、navigate_back、submit_answers、evaluate_answers。自造 navigateTo 之类函数调不通，生成坏按钮。",
  },
  {
    id: "page.03-no-jump",
    category: "page",
    term: "禁止跨节点跳转",
    definition:
      "页面之间不能跳转（宿主没提供跳转接口）。索引页关联子页、子页关联兄弟页一律用纯文本提示，不生成可跳转按钮。goBack() 返回主页是框架自带的，不算跳转。",
  },
  {
    id: "page.04-katex",
    category: "page",
    term: "KaTeX 公式规范",
    definition:
      "公式用 $...$（行内）/ $$...$$（块级），框架自动渲染。动态插入 DOM 的内容若含公式必须调 renderMath() 重渲染，否则显示源码。禁止 Unicode 数学符号（如 ∫∑√ 直接贴）代替 LaTeX。",
  },
  {
    id: "page.05-node-id",
    category: "page",
    term: "node_id 格式",
    definition:
      "只允许小写 kebab-case（字母开头，字母数字连字符，如 mercury、solar-system-planets）。大写/下划线/空格/中文/数字开头一律非法，建页会被拒绝。",
  },
  // ---- 存储与状态 ----
  {
    id: "storage.01-quiz-localstorage",
    category: "storage",
    term: "localStorage 约定",
    definition:
      "页面 JS 可用 localStorage 做本页状态持久化（如 quiz 答题状态），键名必须按节点作用域命名（如 studyTimer.<node_id>），防串页。隐私模式/Electron srcdoc 下可能不可用，读写必须 try/catch 静默降级。",
  },
  {
    id: "storage.02-node-status",
    category: "storage",
    term: "节点 status 语义",
    definition:
      "三态：unvisited 未访问、need_review 待复习、mastered 已掌握。没有 learning 态（老 V1 有，已废弃），写 Skill 时不要引用它。",
  },
  {
    id: "storage.03-mastery",
    category: "storage",
    term: "mastery 画像语义",
    definition:
      "学生画像按概念记掌握度（mastered/weak/learning），由 quiz 判定与 probe 摸底写入。Skill 里要求“记住学生没学会 X”时，应指画像的 mastery，不是节点的 status。",
  },
  // ---- Skill 机制自身 ----
  {
    id: "mechanism.01-trigger",
    category: "mechanism",
    term: "触发是语义匹配不是开关",
    definition:
      "按需 Skill 靠 description 与用户话语的语义匹配触发，没有关键词开关。description 必须写清触发场景；写“当用户说 XXX 时”不如写场景+意图。系统 Skill 无 description，每轮常驻生效。",
  },
  {
    id: "mechanism.02-runs",
    category: "mechanism",
    term: "Run1 选路 / RunN 执行",
    definition:
      "run1 只见 manifest 一行、负责选路激活；被激活 Skill 的全文只进对应执行轮的 system 尾部。审核建议不得假设 run1 看得到全文，也不得假设执行轮看得到别的 Skill 全文。",
  },
  {
    id: "mechanism.03-snapshot",
    category: "mechanism",
    term: "快照冻结语义",
    definition:
      "批量创建时刻冻结 Skill 快照（常驻块 + 已激活全文 + 清单），跑飞中改 Skill 文件/开关不影响本批次；下游按需靠分类器从冻结清单里追补。要求“中途改 Skill 立即对跑飞中任务生效”做不到。",
  },
  {
    id: "mechanism.04-system-cap",
    category: "mechanism",
    term: "系统 Skill 上限",
    definition:
      "系统 Skill 正文 ≤1000 字、每用户 ≤50 条（超了存不进）。要求系统 Skill 写长文、或一次建几十条系统 Skill 做不到。",
  },
  // ---- 影响面定义 ----
  {
    id: "surface.01-six",
    category: "surface",
    term: "六影响面",
    definition:
      "chat 纯聊天、page 介绍/练习/测验页、plan 学习计划、batch 后台批量任务、map 地图结构、profile 学生画像。审核输出的影响面只能从这六个里选，skill-author 也按这套口径描述。",
  },
];

/** 按类别分组渲染（供审核 prompt 与 skill-author 共引）。 */
export function renderConceptsMarkdown(): string {
  const titles: Record<InternalConceptCategory, string> = {
    capability: "能力清单",
    page: "页面约束",
    storage: "存储与状态",
    mechanism: "Skill 机制",
    surface: "影响面",
  };
  const groups = new Map<InternalConceptCategory, InternalConcept[]>();
  for (const c of INTERNAL_CONCEPTS) {
    const list = groups.get(c.category) ?? [];
    list.push(c);
    groups.set(c.category, list);
  }
  const parts: string[] = [`内部概念表 v${INTERNAL_CONCEPTS_VERSION}（以下事实为准，不要凭常识推测）：`];
  for (const category of Object.keys(titles) as InternalConceptCategory[]) {
    const list = groups.get(category) ?? [];
    if (list.length === 0) continue;
    parts.push(`\n### ${titles[category]}`);
    for (const c of list) {
      parts.push(`- ${c.term}：${c.definition}`);
    }
  }
  return parts.join("\n");
}
