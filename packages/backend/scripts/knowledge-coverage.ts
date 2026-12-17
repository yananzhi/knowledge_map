/**
 * knowledge-coverage.ts — 内置依赖图的**学段覆盖面**检查（零 LLM）。
 *
 * 动机：用户要求"小学、初中、高中里面的数学都建好"。光看节点数不够，
 * 要按**课程标准的核心主题清单**逐项确认有没有对应节点 —— 第九轮正是靠它
 * 发现小学数学 13 个核心主题里缺了 9 个（周长/面积/单位换算等整块空白）。
 *
 * 输出：各学段节点数 + 主题清单存在性 + 缺失项。
 * 用法：node --import tsx packages/backend/scripts/knowledge-coverage.ts [subject]
 */
import { loadBuiltinKnowledge } from "../src/services/builtin-knowledge-service.js";

const subject = process.argv[2] ?? "mathematics";

/** 小学数学（人教版）核心主题 → 关键词（命中任一即视为有覆盖）。 */
const ELEMENTARY_TOPICS: [string, string[]][] = [
  ["数的认识（整数/小数/分数/百分数）", ["整数概念", "小数概念", "分数基本概念", "百分数"]],
  ["数位与十进制", ["数位与十进制计数法"]],
  ["整数四则运算", ["整数加法计算", "整数减法计算", "整数乘法计算", "整数除法计算"]],
  ["运算定律", ["加法交换律", "乘法分配律"]],
  ["四则混合运算顺序", ["四则混合运算顺序"]],
  ["估算", ["估算"]],
  ["因数与倍数", ["因数与倍数", "质数与合数", "最大公因数", "最小公倍数"]],
  ["分数运算", ["分数加减运算", "分数乘法", "分数除法"]],
  ["小数运算", ["小数运算", "小数与分数互化"]],
  ["比与比例", ["比的意义", "比例", "比例尺", "解比例"]],
  ["长度单位与换算", ["长度单位与换算"]],
  ["周长", ["周长的概念"]],
  ["面积", ["面积的概念", "长方形与正方形的周长和面积"]],
  ["多边形面积", ["平行四边形、三角形与梯形的面积"]],
  ["圆的认识与周长面积", ["圆的认识", "圆的周长与面积"]],
  ["体积与容积", ["体积与容积", "长方体与正方体的体积"]],
  ["时间单位与换算", ["时间单位与换算"]],
  ["图形的运动（平移/轴对称）", ["平移与轴对称"]],
  ["统计（表/图）", ["统计表", "统计图"]],
  ["可能性", ["可能性"]],
];

/** 初中数学核心主题。 */
const MIDDLE_TOPICS: [string, string[]][] = [
  ["有理数与实数", ["有理数与数系", "有理数加减乘除运算"]],
  ["代数式与整式", ["代数式", "整式加减", "整式乘法", "因式分解"]],
  ["分式", ["分式概念", "分式运算", "分式方程解法"]],
  ["方程与方程组", ["一元一次方程解法", "二元一次方程组解法", "一元二次方程解法"]],
  ["不等式", ["不等式概念与性质", "一元一次不等式解法"]],
  ["函数", ["函数概念", "一次函数图像与性质", "反比例函数", "二次函数图像与性质"]],
  ["三角形与全等", ["三角形基本概念", "全等三角形", "勾股定理"]],
  ["四边形", ["四边形性质与判定"]],
  ["圆", ["圆的基本性质", "切线判定与性质"]],
  ["图形的变换", ["旋转与对称"]],
  ["统计与概率", ["统计表", "平均数中位数众数", "概率初步"]],
];

/** 高中数学核心主题。 */
const HIGH_TOPICS: [string, string[]][] = [
  ["集合与逻辑", ["集合的概念", "命题与真假", "充分条件与必要条件"]],
  ["函数与导数", ["函数的概念", "函数的单调性", "导数的概念"]],
  ["指数对数幂函数", ["指数函数", "对数函数", "幂函数"]],
  ["三角函数", ["任意角与弧度制", "任意角的三角函数", "三角函数的图象与性质"]],
  ["数列", ["数列的概念", "等差数列", "等比数列"]],
  ["不等式", ["不等式的基本性质", "一元二次不等式的解法", "简单线性规划"]],
  ["平面向量", ["平面向量的概念与运算", "平面向量的数量积"]],
  ["立体几何", ["基本几何体与直观图", "空间平行关系", "空间垂直关系"]],
  ["解析几何", ["直线方程的求法", "圆的方程", "椭圆", "双曲线", "抛物线"]],
  ["概率统计", ["古典概型", "条件概率", "抽样与总体分布", "变量相关与线性回归"]],
  ["复数", ["复数的概念", "复数的四则运算"]],
];

const g = await loadBuiltinKnowledge();
if (!g) { console.error("找不到内置知识目录"); process.exit(1); }
const nodes = [...g.nodes.values()].filter((n) => (g.fileOf.get(n.id) ?? "").startsWith(subject));
const names = nodes.map((n) => n.name);

const byLevel: Record<string, number> = {};
for (const n of nodes) byLevel[n.level ?? "?"] = (byLevel[n.level ?? "?"] ?? 0) + 1;
console.log(`学科 ${subject}：${nodes.length} 个节点，学段分布 ${JSON.stringify(byLevel)}\n`);

let totalMissing = 0;
for (const [label, topics] of [
  ["小学", ELEMENTARY_TOPICS],
  ["初中", MIDDLE_TOPICS],
  ["高中", HIGH_TOPICS],
] as [string, [string, string[]][]][]) {
  const missing = topics.filter(([, kws]) => !names.some((n) => kws.includes(n)));
  totalMissing += missing.length;
  console.log(`=== ${label}（${topics.length} 个核心主题，缺 ${missing.length}）===`);
  for (const [topic, kws] of topics) {
    const hits = names.filter((n) => kws.includes(n));
    console.log(`  ${hits.length > 0 ? "✓" : "✗ 缺"} ${topic}${hits.length ? `  → ${hits.join("、")}` : ""}`);
  }
  console.log();
}
console.log(`合计缺失主题：${totalMissing}`);
