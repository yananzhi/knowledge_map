/**
 * gen-rt4-fixture.mjs — 生成 R-T4（大页预算验收）用的 ~59KB 种子页面。
 *
 * 构成（确定性，无随机/时间）：
 *  1. 底座：src/agents/__test_fixtures__/refraction-intro-large.html（46KB 真实页面）。
 *  2. 1 个带真 bug 的动画区（按钮无事件绑定，review-v2 应检出并修复）。
 *  3. 若干填充知识节（每节 ~1KB 真实文本 + 公式），凑到 ≥55KB。
 *
 * 用法：node scripts/tmp/gen-rt4-fixture.mjs（输出到 337 用例的 fixture/）。
 * R-T4 断言：review_page 在此页上输入 tokens <8000、tool 结果 <12KB、<60s。
 * 老链路在同量级页面上曾Guardian达到 40k tokens / 1809s（实验1）。
 */
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..", "..");
const BASE = path.join(ROOT, "packages/backend/src/agents/__test_fixtures__/refraction-intro-large.html");
const OUT = path.join(ROOT, "packages/backend/src/test-cases/337-review-large-page-budget/fixture/large-page.html");

const BUG_SECTION = `
<!-- R-T4 可检出 bug：播放按钮无事件绑定（review-v2 事件检查应发现并修复） -->
<div class="animation-container" id="anim-rt4-player">
  <h2>波动演示器</h2>
  <canvas id="rt4-canvas" width="320" height="180"></canvas>
  <div style="margin-top: 8px;">
    <button id="btn-rt4-play" class="btn-play">播放波动</button>
  </div>
  <script>
  (function () {
    var canvas = document.getElementById("rt4-canvas");
    var ctx = canvas.getContext("2d");
    var t = 0;
    function draw() {
      ctx.clearRect(0, 0, 320, 180);
      ctx.beginPath();
      for (var x = 0; x < 320; x += 4) {
        var y = 90 + Math.sin((x + t) * 0.05) * 40;
        if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
      t += 2;
      requestAnimationFrame(draw);
    }
    draw();
    // BUG：btn-rt4-play 从未绑定 click，点播放没反应。
  })();
  </script>
</div>`;

function fillerSection(i) {
  return `
<section id="section-rt4-${i}">
  <h2>第 ${i} 节：波动与能量</h2>
  <p>波在传播过程中把能量从一处带到另一处，但介质本身并不随波迁移。以绳波为例，
  每一小段绳子只在平衡位置附近振动，振动状态（相位）沿绳传播。波速 $v$、波长
  $\\lambda$、频率 $f$ 满足 $$v = \\lambda f$$。对简谐波，$t$ 时刻 $x$ 处质点的位移为
  $$y(x,t) = A\\sin(kx - \\omega t + \\varphi_0)$$，其中 $k = 2\\pi/\\lambda$ 为波数，
  $\\omega = 2\\pi f$ 为角频率。能量密度与振幅平方成正比：$w \\propto A^2$。</p>
  <div class="tip">小贴士：先看懂第 ${i} 节的公式再往下，下一节要用到波速关系。</div>
  <div class="example">例：频率为 $50\\mathrm{Hz}$ 的声波在空气中（$v=340\\mathrm{m/s}$）
  的波长为 $\\lambda = v/f = 6.8\\mathrm{m}$。</div>
</section>`;
}

const base = await fse.readFile(BASE, "utf-8");
let html = base.replace(/<\/body>/i, `${BUG_SECTION}\n</body>`);
let i = 0;
while (Buffer.byteLength(html, "utf-8") < 55 * 1024) {
  i += 1;
  html = html.replace(/<\/body>/i, `${fillerSection(i)}\n</body>`);
}
await fse.outputFile(OUT, html);
console.log(`sections=${i} bytes=${Buffer.byteLength(html, "utf-8")}`);
