/**
 * probe.mjs — 用真 Chromium 量 ChatPanel 这根高度链，回答三件事：
 *   1. 一条视觉审核报告会让 banner 撑多高、把 Messages 压到多小；
 *   2. 多长的报告会把输入框（composer）顶出可视区（= 用户说的"整个页面都看不到"）；
 *   3. 窄窗口下 TabBar 所在中列会不会被固定宽 480px 的聊天列压成 0 宽（"标签框看不到"）。
 *
 * 复刻对象：packages/frontend/src/components/ChatPanel/ChatPanel.tsx:1922 起的 banner
 * 与 :1814 起的 flex 列，样式逐条从源码抄来（见 replica.html 顶部注释的行号）。
 */
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(dir, "replica.html"), "utf8");

/** 仿 renderVisualReviewReport()（hook.ts:234）：issues-remain 的一行 */
const line = (obs, exp) => `- [medium] ${obs}（应为：${exp}）`;

const CASES = [
  {
    name: "A. 1 条短报告（pass+1观察）",
    reports: ["**视觉审核**：未发现需要修复的问题（另有 1 条轻微观察）。"],
  },
  {
    name: "B. 1 条 issues-remain（实测最短）",
    reports: [
      "**视觉审核**：发现 1 个未解决的问题：\n" +
        line(
          "页面底部黄色提示框「做错的同学看这里」内，公式显示为原始文本$I = \\frac(U)(R)$，未渲染成数学公式",
          "应渲染为 I = U/R 的分数形式，不应显示 $ 符号与 LaTeX 源码",
        ),
    ],
  },
  {
    name: "C. 截图那一幕（2 条累积，其中 1 条长 finding）",
    reports: [
      "**视觉审核**：发现 1 个未解决的问题：\n" +
        line(
          "交互拼图 step 2/3 点击「急刹车」后，画面里四名乘客仍直立站在车厢内（与初始帧、与 step 1/3 的姿态基本一致），顶部没有出现刹车时应有的红色「惯性！往前扑」文字；按钮下方提示反而变成了「先点『发车』让车跑起来，再点『急刹车』才有效果哦。」。对照代码，这句提示只在 state==='idle' 的分支出现（doBrake 的 else 分支），即点击刹车时车并未处于 running 状态，因此 doBrake 里 speed=max(speed,6)、state='braking'、tilt 增大到 1.15 的刹车逻辑完全没有执行。也就是说，这组 3 步采集里从头到尾都没有出现「急刹车→乘客向前扑倒→红色惯性文字」这一核心画面。",
          "点击「急刹车」后应能看到车减速停下、乘客上半身因惯性向前扑倒（代码中 tilt 由 -0.15 变为 +1.15 rad），并出现红色「惯性！往前扑」提示文字，直观表达“车停了人还在往前冲”的惯性现象。",
        ),
      "**视觉审核**：发现 1 个未解决的问题：\n" +
        line(
          "静止态拼图的底部分页按钮把容器右下角遮住了约 1/4；步骤指示器与画布边缘重叠",
          "分页按钮应在容器内预留安全边距，不与画布重叠",
        ),
    ],
  },
  {
    name: "D. 3 条 finding（各 ≈300 字）",
    reports: [
      "**视觉审核**：发现 3 个未解决的问题：\n" +
        Array.from({ length: 3 })
          .map((_, i) => line("画面问题描述".repeat(35) + ` #${i + 1}`, "期望的正确表现".repeat(15)))
          .join("\n"),
    ],
  },
  {
    name: "E. 单条超长 finding（≈3000 字，critic 长篇叙事）",
    reports: ["**视觉审核**：发现 1 个未解决的问题：\n" + line("观察描述文字".repeat(300), "应为的正确表现".repeat(150))],
  },
];

const VIEWPORTS = [
  { name: "窄窗口 424×1064", width: 424, height: 1064, dsf: 2 },
  { name: "手机宽 767×900", width: 767, height: 900, dsf: 2 },
  { name: "桌面 1440×900", width: 1440, height: 900, dsf: 1 },
];

const measure = () => {
  const r = (id) => {
    const b = document.getElementById(id).getBoundingClientRect();
    return { top: Math.round(b.top), bottom: Math.round(b.bottom), h: Math.round(b.height), w: Math.round(b.width) };
  };
  const panel = document.getElementById("chatpanel");
  const input = r("input");
  return {
    banner: r("banner"),
    messages: r("messages"),
    input,
    center: r("center"),
    tabbar: r("tabbar"),
    viewportH: window.innerHeight,
    panelOverflow: panel.scrollHeight - panel.clientHeight,
    composerVisible: input.bottom <= window.innerHeight + 0.5,
    bannerChars: document.getElementById("banner").innerText.length,
  };
};

const browser = await chromium.launch();
for (const vp of VIEWPORTS) {
  const ctx = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    deviceScaleFactor: vp.dsf,
  });
  const page = await ctx.newPage();
  await page.setContent(html, { waitUntil: "load" });
  const base = await page.evaluate(measure);
  console.log(`\n=== ${vp.name}  (viewport ${vp.width}×${vp.height} CSS px) ===`);
  console.log(
    `无警告基线：中列宽 ${base.center.w}px / TabBar 宽 ${base.tabbar.w}px / Messages 高 ${base.messages.h}px / 面板高 ${base.messages.h + base.banner.h + base.input.h + 33}px`,
  );
  console.log(
    "报告                                    字符   banner高  Messages高  输入框bottom  输入框可见  面板溢出",
  );
  for (const c of CASES) {
    await page.evaluate((reports) => window.__setWarning(reports), c.reports);
    const m = await page.evaluate(measure);
    console.log(
      `${c.name.padEnd(42)}${String(m.bannerChars).padStart(5)}${String(m.banner.h).padStart(9)}` +
        `${String(m.messages.h).padStart(11)}${String(m.input.bottom).padStart(13)}` +
        `${(m.composerVisible ? "  是" : "  否 ←顶出可视区").padStart(11)}${String(m.panelOverflow).padStart(10)}`,
    );
  }
  await ctx.close();
}
await browser.close();
