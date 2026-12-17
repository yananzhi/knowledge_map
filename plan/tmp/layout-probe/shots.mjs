/**
 * shots.mjs — 修复前 / 修复后各拍一张（同一份复刻 DOM、同一份长报告），
 * 用来看"横幅吃光整列"到底长什么样、修完变成什么样。
 * 复刻样式来源见 replica.html 顶部行号注释。
 */
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(dir, "replica.html"), "utf8");

const LONG = [
  "**视觉审核**：发现 3 个未解决的问题：\n" +
    "- [high] 交互拼图 step 2/3 点击「急刹车」后，画面里四名乘客仍直立站在车厢内（与初始帧、与 step 1/3 的姿态基本一致），" +
    "顶部没有出现刹车时应有的红色「惯性！往前扑」文字；按钮下方提示反而变成了「先点『发车』让车跑起来，再点『急刹车』才有效果哦。」。" +
    "对照代码，这句提示只在 state==='idle' 的分支出现（doBrake 的 else 分支），即点击刹车时车并未处于 running 状态，" +
    "因此 doBrake 里 speed=max(speed,6)、state='braking'、tilt 增大到 1.15 的刹车逻辑完全没有执行。" +
    "也就是说，这组 3 步采集里从头到尾都没有出现「急刹车 → 乘客向前扑倒 → 红色惯性文字」这一核心画面。" +
    "（应为：点击「急刹车」后应能看到车减速停下、乘客上半身因惯性向前扑倒（代码中 tilt 由 -0.15 变为 +1.15 rad），" +
    "并出现红色「惯性！往前扑」提示文字，直观表达“车停了人还在往前冲”的惯性现象。）\n" +
    "- [medium] 页面底部黄色提示框「做错的同学看这里」内，公式显示为原始文本 $I = \\frac(U)(R)$（含 $ 符号和 \\frac 源码），" +
    "未渲染成数学公式；同时容器右侧出现横向滚动条。（应为：渲染为 I = U/R 的分数形式，不显示 $ 符号与 LaTeX 源码。）\n" +
    "- [low] 静止态拼图的底部分页按钮把容器右下角遮住约 1/4，步骤指示器与画布边缘重叠。（应为：分页按钮在容器内预留安全边距。）",
  "**视觉审核**：已修复 1 个问题，仍有 1 个未解决：\n" +
    "- [medium] 乘客「扑倒」的过程帧只截到第 1 帧，tilt 的变化没有体现在拼图里，critic 无法判断惯性方向是否与车的运动方向一致；" +
    "建议把交互逐步拼图的采样点数从 3 提到 5，覆盖「发车 → 加速 → 急刹 → 回弹 → 静止」整条时序（应为：拼图覆盖完整时序）。",
];

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
await page.setContent(html, { waitUntil: "load" });

for (const [name, legacy] of [["before", true], ["after", false]]) {
  await page.evaluate(([texts, lg]) => window.__setWarning(texts, lg), [LONG, legacy]);
  await page.waitForTimeout(150);
  const m = await page.evaluate(() => {
    const r = (id) => document.getElementById(id).getBoundingClientRect();
    const banner = r("banner"), messages = r("messages"), input = r("input");
    return {
      banner: Math.round(banner.height),
      messages: Math.round(messages.height),
      inputBottom: Math.round(input.bottom),
      viewportH: window.innerHeight,
      composerVisible: input.bottom <= window.innerHeight + 0.5,
    };
  });
  await page.screenshot({ path: path.join(dir, `shot-${name}.png`) });
  console.log(`${name}: 横幅 ${m.banner}px / Messages ${m.messages}px / 输入框底边 ${m.inputBottom} (视口 ${m.viewportH}) / 输入框可见=${m.composerVisible}`);
}
await browser.close();
