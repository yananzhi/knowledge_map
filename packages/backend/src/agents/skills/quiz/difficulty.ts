/**
 * difficulty.ts — 出题难度阶梯的**唯一真相源**（single source of truth）。
 *
 * 为什么要它（问题由来）：出题默认偏简单。根因不是模型不听话，是**三处提示词各说各话**：
 *  · quiz Skill 的「题型与难度」只写了"5-8 题 / 3-5 题"，没有任何难度维度；
 *  · page-gen 子 agent（长程/批量任务真正建题页的地方）**完全看不到**题页内容规范与难度要求，
 *    批量出的题页既无 data-q-id 结构约束，也无难度递进 —— 用户没提要求时就是"随手出几道简单题"；
 *  · planner 拆题页时只被要求填 `constraints.node_type`，没有被要求拆难度档。
 *
 * 修法：把"难度怎么分档、每档考什么、默认几页"收敛到本文件，三处提示词从这里取文本，
 * 不各写一份（两处存必然改一处漏一处）。
 *
 * 反重叠（刻意**不写**）：
 *  · 题页 HTML 结构规范（data-q-id / data-answer / data-explanation / 按钮）——`definition.ts` 的职责；
 *  · 审核检查清单（选项重复、答案键是否匹配）——`skills/review/methodology.ts` 的职责；
 *  · 用户问确认的**流程**（何时 ask_user、问完怎么把选择带下去）——batch Skill 的职责，本文件只给选项集。
 */

/** 四档难度（序即难度序，勿随意调整：`DIFFICULTY_TIERS` 与之同序）。 */
export const DIFFICULTY_LEVELS = ["basic", "intermediate", "advanced", "challenge"] as const;

export type DifficultyLevel = (typeof DIFFICULTY_LEVELS)[number];

export interface DifficultyTier {
  /** 机器值（constraints.difficulty 传这个） */
  readonly level: DifficultyLevel;
  /** 中文档名 */
  readonly label: string;
  /** 分册标题建议（一次出多页时，第 N 页用「第 N 阶：<pageTitle>」） */
  readonly pageTitle: string;
  /** 命题要求：这一档考什么（直接进提示词） */
  readonly requirements: readonly string[];
  /** 典型题型偏好 */
  readonly questionShapes: readonly string[];
}

/** 四档定义。措辞面向小学生场景，但要求本身对任意学科通用。 */
export const DIFFICULTY_TIERS: readonly DifficultyTier[] = [
  {
    level: "basic",
    label: "基础",
    pageTitle: "基础过关",
    requirements: [
      "只考刚讲过的基本事实与一步到位的直接计算，题干短、条件单一",
      "不设陷阱、不绕弯、不需要两步以上推理",
      "允许有 1 道识别题（'下面哪个是……'），但其余必须是真做题",
    ],
    questionShapes: ["单选", "填空", "一步计算/问答"],
  },
  {
    level: "intermediate",
    label: "中等",
    pageTitle: "熟练运用",
    requirements: [
      "两步以内的小综合：需要在两个知识点之间来回转换，或对给定条件做简单判断",
      "条件要写全（如'一个数的 3 倍比它的 2 倍多 5'），不能靠猜",
      "可以用生活场景包装，但场景只是外壳，解法仍是本知识点范围内的",
    ],
    questionShapes: ["单选", "多选", "填空", "两步计算/问答"],
  },
  {
    level: "advanced",
    label: "难",
    pageTitle: "难点突破",
    requirements: [
      "三步以上的推理：给条件→判断分支→得出结论，中途要自己选方法",
      "必须含易错题：针对典型错误出题（符号写反、漏条件、单位/进率搞错、概念混淆、约分忘乘因子）",
      "可以出现条件变式（同一知识点换个问法、换个数据），不能只是照抄讲义例题",
    ],
    questionShapes: ["多选", "填空", "分步计算/推理问答"],
  },
  {
    level: "challenge",
    label: "挑战",
    pageTitle: "综合应用",
    requirements: [
      "与其它领域知识结合的应用题：把本知识点接到生活场景或另一个学科（如代数接几何、语法接阅读、物理接生活）上",
      "必须含易错题，且解析要指出'学生通常会怎么想错、为什么错'",
      "题目要有真实信息不全、需要自己补一个常识条件的情形（如'一张纸对折几次后有多厚'）",
    ],
    questionShapes: ["分步应用/问答", "开放表述题（需人工评估）"],
  },
] as const;

/** 默认分册页数：用户没指定时，一次「练习题」出四页，难度逐页递增。 */
export const DEFAULT_EXERCISE_PAGE_COUNT = 4;

/**
 * 页内四档梯度模式：不分页，一页内含四档。
 *
 * 为什么需要它（与「拆四页」并存）：预构建学习计划路径（`learning-prebuild-service`）
 * 每个概念只建一个题页，没有「拆页」这个动作可用。若继续走单档，题页就被压平成一档
 * （现场事故：分数批 3 个练习页全是 intermediate，basic/advanced 两档永远缺席）。
 * 分级必须落到**页内**，否则这条路径等于没有分级。
 *
 * 机器值走 constraints.difficulty 传（本字符串），调用方与 page-gen 共用本文件定义，
 * 不各自硬编码字符串。
 */
export const DIFFICULTY_LADDER_MODE = "ladder";

/** 单页内四档梯度时，每档最少题量（产品决策 2026-10-05：每档至少 10 题）。 */
export const DEFAULT_MIN_QUESTIONS_PER_TIER = 10;

/** 宽松解析：constraints.difficulty 是否表示「页内四档梯度」。 */
export function isLadderDifficulty(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === DIFFICULTY_LADDER_MODE;
}

/** 档位 → 定义（越界值返回 undefined，由调用方回落）。 */
export function tierOf(level: DifficultyLevel): DifficultyTier {
  const found = DIFFICULTY_TIERS.find((t) => t.level === level);
  // 循环上不可能为 undefined（level 取自 DIFFICULTY_LEVELS）；兜底取首档保证返回确定值。
  return found ?? DIFFICULTY_TIERS[0]!;
}

/**
 * 宽松解析 constraints.difficulty / 用户原话里的难度词。
 * planner 让 LLM 填约束，模型可能填 "简单"/"easy"/"中级"/"L2" 等，这里统一收敛。
 * 无法判定返回 undefined（调用方走默认分册，不要硬猜成 basic —— 那正是"默认偏简单"的病根）。
 */
export function normalizeDifficultyLevel(value: unknown): DifficultyLevel | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim().toLowerCase();
  if (!v) return undefined;
  const table: ReadonlyArray<readonly [DifficultyLevel, readonly string[]]> = [
    ["basic", ["basic", "easy", "b1", "简单", "容易", "基础", "入门", "初级", "低"]],
    ["intermediate", ["intermediate", "medium", "normal", "mid", "m1", "中等", "中级", "适中", "一般"]],
    ["advanced", ["advanced", "hard", "difficult", "a1", "难", "较难", "困难", "较难"]],
    ["challenge", ["challenge", "extra", "extreme", "c1", "挑战", "很难", "极难", "拔高", "综合应用", "应用题", "应用"]],
  ];
  for (const [level, words] of table) {
    if (words.some((w) => v === w || v.includes(w))) return level;
  }
  return undefined;
}

/** 四档表格（提示词正文里的总览表）。 */
function renderTierTable(): string {
  const rows = DIFFICULTY_TIERS.map(
    (t) => `| ${t.label} | ${t.pageTitle} | ${t.requirements[0]} |`,
  );
  return ["| 档位 | 分册页 | 这一档考什么 |", "| --- | --- | --- |", ...rows].join("\n");
}

/** 易错题与跨领域应用题的硬规则（易错档位由「必含档位」标注）。 */
const MUST_INCLUDE_RULES: readonly string[] = [
  "- **禁止四档同难度**：同一份练习里每档至少 1 道题只考本档要求，学生要能明显感到「越来越难」。",
  "- **易错题**（难 / 挑战档必含）：针对典型错误出题，解析要写清「错在哪」。高频坑：符号写反、漏条件、"
  + "单位或进率搞错、概念混淆、约分/化简忘乘因子、把结论当条件用。",
  "- **跨领域应用题**（挑战档必含）：把本知识点接到生活场景或另一个学科上出题，如代数接几何、"
  + "英语语法接阅读、物理接日常估算。要求信息不全、需要学生自己补一个常识条件。",
  "- **不出超纲题**：用到的每个前置知识都必须在本页面（或同批已建页面）讲过，不许拿没学过的概念考学生。",
  "- **题干写全**：条件、已知、所求一律写明，不用'某数''那个'等指代；面向小学生，短句、无生僻词。",
  "- **每题必须标 data-concepts**（本页练的知识点），并按「答案解析通用要求」给出逐项解析与考察知识点。",
  "- **用户明确指定了难度/题量/范围时以用户为准**，但同一份练习内部仍要保留难度梯度。",
];

/**
 * 难度阶梯总段（quiz Skill / page-gen 共用）。
 * @param level 指定档位时收窄为「只出这一档」的写法；缺省给四档总览。
 */
export function buildDifficultyLadderMarkdown(level?: DifficultyLevel): string {
  if (level) return buildSingleTierMarkdown(level);
  return [
    "用户没指定难度时，按下面四档出题（一次出练习题默认拆成四页，难度逐页递增）：",
    "",
    renderTierTable(),
    "",
    "默认分册（四页，页名可直接用作节点标题）：",
    ...DIFFICULTY_TIERS.map((t, i) => `${i + 1}. 第 ${i + 1} 阶「${t.pageTitle}」（${t.label}）：${t.requirements.join("；")}`),
    "",
    "硬规则：",
    ...MUST_INCLUDE_RULES,
  ].join("\n");
}

/**
 * 单档写法（page-gen 拆成多页时，每页只吃这一段）。
 * 明确写死"不要混入其它档"，这是批量出题偏简单的直接解药。
 */
export function buildSingleTierMarkdown(level: DifficultyLevel): string {
  const tier = tierOf(level);
  return [
    `本页只出「${tier.label}」这一档的题（分册页名建议：第 N 阶「${tier.pageTitle}」）。`,
    "",
    "本页出题要求：",
    ...tier.requirements.map((r) => `- ${r}`),
    "",
    "题型建议：",
    `- 优先用：${tier.questionShapes.join("、")}`,
    "",
    "本页硬规则：",
    "- **不要混入其它档**：本页题目难度必须与其它分册可分辨（简单页不要出现推理题，难题页不要全是照抄例题）。",
    ...MUST_INCLUDE_RULES.slice(1).map((r) => r),
  ].join("\n");
}

/**
 * 单页内四档梯度写法（不分页，一个题页里含四档，预构建的 quiz 页用）。
 *
 * 与 `buildSingleTierMarkdown` 的区别是**不许混档**这条反了：这里就是要混，且必须
 * 分段可辨；与 `buildDifficultyLadderMarkdown()`（无参版）的区别是那个讲的是
 * 「拆成四页」，这个讲的是「一页四段」，题量口径也不同（每档至少 N 题）。
 */
export function buildInPageLadderMarkdown(minPerTier: number = DEFAULT_MIN_QUESTIONS_PER_TIER): string {
  const total = minPerTier * DIFFICULTY_TIERS.length;
  return [
    `本页不分页，**页内含四档梯度**：按「基础 → 中等 → 难 → 综合应用」顺序分段出题，`
      + `每档至少 ${minPerTier} 题，合计至少 ${total} 题。`,
    "",
    renderTierTable(),
    "",
    "分档要求（每档单独成段，段内题目只考本档）：",
    ...DIFFICULTY_TIERS.map((t, i) =>
      `- 第 ${i + 1} 段「${t.pageTitle}」（${t.label}）：至少 ${minPerTier} 题。${t.requirements.join("；")}`,
    ),
    "",
    "页面结构要求：",
    "- 每档一个独立小节，小标题写明档位名（如「第 1 阶 基础过关」），让学生看得出难度在爬升。",
    "- 四段之间加一条分隔（分隔线或小标题均可），不要把四档的题混在同一段里。",
    "",
    "硬规则：",
    ...MUST_INCLUDE_RULES,
  ].join("\n");
}

/** 批量/长程任务里 ask_user 的档位选项（给用户点的，不要再自己解释一遍）。 */
export const DIFFICULTY_ASK_USER_OPTIONS: readonly string[] = [
  "基础：只考基本知识，一步到位，不要陷阱",
  "中等：两步小综合，条件写全",
  "难：多步推理 + 易错题",
  "四级都要：拆成四页，简单→中等→难→综合应用",
];

/** 批量/长程任务里 ask_user 的问题文案。 */
export const DIFFICULTY_ASK_USER_QUESTION =
  "这次出的题要什么难度？（不选就默认四级递进，拆成四页）";