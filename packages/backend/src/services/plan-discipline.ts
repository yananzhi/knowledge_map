/**
 * plan-discipline.ts — 学习计划母节点的「学科归属」解析（纯函数，无 IO）。
 *
 * 背景（DEV 事故 2026-10-04，力学计划）：
 *   `resolvePlanParentId` 找不到 label==goal_concept 的节点时，直接挂到「用户触发时选中的节点」
 *   ——当时选中的是数学下的「前置摸底测验页」，于是 **力学 成了数学测验页的子节点**，
 *   既没进「科学」也没进「物理」。
 *
 * 本模块只回答一个问题：**这个概念属于哪个学科节点？**（例如 力学 → 科学/物理）
 * 具体「节点不存在就创建」的 IO 由调用方（learning-prebuild-service）做，
 * 这样本模块可以纯函数单测，且不掺数据层细节。
 *
 * 判定顺序：goal_concept（更强）→ goal（兜底文本）；按关键词最长匹配，避免「力」误伤。
 */

export interface DisciplineTarget {
  /** 顶层学科节点 id（地图根下已有的 6 个之一：math / chinese / english / science / general / profession） */
  subjectId: string;
  /** 二级学科节点（如 物理）；null = 直接挂 subjectId 本身（数学/语文/英语 无二级学科） */
  discipline: { id: string; label: string } | null;
  /** 命中依据（日志与审计用） */
  reason: string;
}

interface DisciplineRule {
  subjectId: string;
  discipline: { id: string; label: string } | null;
  keywords: string[];
}

/** 规则表：顺序 = 兜底优先级（同长度关键词先命中者赢）；长关键词优先由打分保证。 */
const RULES: DisciplineRule[] = [
  {
    subjectId: "science",
    discipline: { id: "physics", label: "物理" },
    keywords: [
      "物理", "力学", "机械运动", "牛顿", "二力平衡", "重力", "质量", "密度", "压强", "浮力",
      "杠杆", "滑轮", "惯性", "速度", "加速度", "摩擦力", "功与能", "能量转化", "电学", "电路",
      "磁场", "光学", "声学", "热学", "物态", "阿基米德",
    ],
  },
  {
    subjectId: "science",
    discipline: { id: "chemistry", label: "化学" },
    keywords: ["化学", "分子", "原子", "元素", "化合物", "酸碱", "溶液", "氧化", "化学式", "摩尔"],
  },
  {
    subjectId: "science",
    discipline: { id: "biology", label: "生物" },
    keywords: ["生物", "细胞", "遗传", "光合作用", "呼吸作用", "生态系统", "人体", "器官", "神经", "激素"],
  },
  {
    subjectId: "math",
    discipline: null,
    keywords: [
      "数学", "代数", "几何", "方程", "函数", "不等式", "分数", "小数", "整数", "面积", "体积",
      "周长", "比例", "正比例", "统计", "概率", "勾股", "三角", "集合", "数列", "微积分",
    ],
  },
  {
    subjectId: "chinese",
    discipline: null,
    keywords: ["语文", "汉字", "字词", "拼音", "阅读", "写作", "作文", "古诗", "文言文", "修辞", "语法辨析"],
  },
  {
    subjectId: "english",
    discipline: null,
    keywords: ["英语", "单词", "时态", "听力", "口语", "英语阅读", "英语写作", "音标"],
  },
];

/** 在文本里找该规则命中的最长关键词（无命中返回 null） */
function longestHit(text: string, keywords: string[]): string | null {
  let best: string | null = null;
  for (const k of keywords) {
    if (text.includes(k) && (best === null || k.length > best.length)) best = k;
  }
  return best;
}

/**
 * 解析概念所属学科。
 *
 * @param goalConcept 计划的目标概念（如「力学」）—— 权重最高
 * @param goal        计划目标原话（如「系统学习初中物理力学（含小学科学基础）」）—— 兜底
 * @returns 命中的学科目标；两条文本都没命中任何关键词时返回 null（调用方回落旧锚点策略）
 */
export function resolveDisciplineForConcept(goalConcept: string, goal?: string): DisciplineTarget | null {
  const primary = goalConcept ?? "";
  const secondary = goal ?? "";
  // ① goal_concept 命中：取最长关键词最大者
  let best: { rule: DisciplineRule; hit: string } | null = null;
  for (const rule of RULES) {
    const hit = longestHit(primary, rule.keywords);
    if (hit && (best === null || hit.length > best.hit.length)) best = { rule, hit };
  }
  if (best) {
    return { ...best.rule, reason: `goal_concept「${primary}」命中「${best.hit}」` };
  }
  // ② goal 文本兜底
  for (const rule of RULES) {
    const hit = longestHit(secondary, rule.keywords);
    if (hit && (best === null || hit.length > best.hit.length)) best = { rule, hit };
  }
  if (best) {
    return { ...best.rule, reason: `goal「${secondary}」命中「${best.hit}」` };
  }
  return null;
}

/** 学科目标 → 便于断言/日志的一行描述 */
export function describeDisciplineTarget(target: DisciplineTarget): string {
  const chain = target.discipline ? `${target.subjectId} > ${target.discipline.id}` : target.subjectId;
  return `${chain}（${target.reason}）`;
}
