/**
 * R8b — 真实数据下 readFullMap 后前端渲染流畅度 / 内存验证（半自动化交互式测试）
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 守护不变式：INV-4a（流畅度 / 内存是 jsdom 测不了的维度，需真实浏览器 + 人判断）
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## 如何运行
 *   node packages/frontend/src/interactive/r8-render-perf.mjs
 *
 * ## 前置条件
 *   1. 项目已 `npm install`（根 node_modules 含 @playwright/test，chromium 已安装）
 *   2. 真实数据 fixture 存在：
 *      packages/backend/data-test/fixtures/real-env/default/（208 节点）
 *   3. packages/backend/data/default/config.json 存在有效 LLM 配置（fixture 不含 config.json，
 *      脚本检测：若缺失则提示用户先配置，或沿用已存在的 config.json）
 *   4. 端口 3001（backend）/ 5173（frontend）空闲，或脚本会复用已运行的实例
 *
 * ## 人会在哪步被问到什么（stdin 问答）
 *   自动采集完性能指标后，依次提问：
 *     Q1：「首次渲染耗时 X ms，长任务 Y 个（最长 Z ms），FPS 平均 A。你认为可接受吗？(y/n)」
 *     Q2：「5 次刷新内存水位：[X1..X5] MB，趋势是否持续上涨（泄漏）？(y/n)」
 *     Q3：「交互（缩放/平移/折叠）过程中，你视觉上感觉流畅吗？(y/n)」
 *   每个问题等待 stdin 单行输入（y/n），回答后继续。
 *
 * ## 自动完成的部分
 *   1. 准备真实数据：复制 fixture → packages/backend/data/default/（已存在则备份）
 *   2. 启动 backend（packages/backend `npm run dev`）+ 轮询 /api/health
 *   3. 启动 frontend dev server（packages/frontend `npm run dev`）+ 轮询 5173
 *   4. 启动 Playwright chromium（headless: false，可见浏览器）
 *   5. 打开 http://localhost:5173/?user=default，等地图加载
 *   6. 采集基础性能指标（首次渲染耗时 / DOM 节点数 / 内存快照 / 长任务）
 *   7. 自动执行交互序列（缩放 wheel / 平移 drag / 折叠展开 / focus 双击）+ 采 FPS
 *   8. 反复刷新地图 5 次（reload），每次后采内存快照
 *   9. 输出性能报告 → 3 个 stdin 问答 → 输出结论
 *
 * ## 退化策略
 *   若 Playwright 自动交互（wheel/drag/双击）在真实地图上难以精确触发，脚本会在
 *   采集完基础指标 + 5 次 reload 内存后，提示用户在浏览器里手动操作一遍
 *   （缩放/平移/折叠），同时脚本后台持续采样 FPS，人操作完回 stdin 确认 Q3。
 *
 * ## 清理
 *   关闭浏览器 → 停止 backend/frontend 进程 → 恢复原有 data/default 备份
 *
 *   信号处理：注册了 SIGINT/SIGTERM/exit handler，Ctrl+C 或 kill 时走 cleanupSync
 *   + restoreData。**Windows 限制**：外部 kill / TaskStop 强杀不触发信号 handler
 *   也不触发 exit handler——同控制台 Ctrl+C 才有效。Linux/macOS 下
 *   SIGTERM kill 能干净清理。
 *
 *   看门狗自愈：启动时调 recoverIfCrashed()——若检测到 default.r8b-backup 残留
 *   （上次强杀未恢复），自动恢复备份 + 清 pid 文件，再继续本次运行。即便被
 *   TaskStop 强杀，下次跑脚本会自愈，无需手动恢复。
 *
 * ## 不进全量测试
 *   本脚本不进 npm test / test:all / scripts/test.mjs；手动运行。
 */

import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import {
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// ─────────────────────────────────────────────────────────────────────────────
// 常量
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..", "..");
const BACKEND_DIR = join(REPO_ROOT, "packages", "backend");
const FRONTEND_DIR = join(REPO_ROOT, "packages", "frontend");

const FIXTURE_DIR = join(BACKEND_DIR, "data-test", "fixtures", "real-env", "default");
const RUNTIME_DATA_DIR = join(BACKEND_DIR, "data", "default");
const BACKUP_DIR = join(BACKEND_DIR, "data", "default.r8b-backup");
/** 看门狗 pid 文件：脚本启动写 pid，正常退出删除。下次启动若存在 = 上次强杀残留 */
const PID_FILE = join(BACKEND_DIR, "data", "default.r8b-pid");

const BACKEND_PORT = Number(process.env.BACKEND_PORT ?? 3001);
const FRONTEND_PORT = Number(process.env.FRONTEND_PORT ?? 5173);
const BACKEND_HEALTH_URL = `http://127.0.0.1:${BACKEND_PORT}/api/health`;
const FRONTEND_URL = `http://localhost:${FRONTEND_PORT}/?user=default`;

// 超时（毫秒）
const WAIT_BACKEND_MS = 60_000;
const WAIT_FRONTEND_MS = 60_000;
const WAIT_MAP_RENDER_MS = 30_000;
const POLL_INTERVAL_MS = 500;

// FPS 采样
const FPS_SAMPLE_MS = 3_000; // 每次采样窗口
const FPS_FRAME_TARGET = 60;

// 长任务阈值（PerformanceObserver longtask 自带 >50ms）
const LONG_TASK_WARN_MS = 100;

// 内存阈值参考（MB）
const MEM_LEAK_SLOPE_WARN = 5; // 每次 reload 平均上涨 >5MB 视为可疑
const RELOAD_ROUNDS = Number(process.env.R8B_RELOAD_ROUNDS ?? 5); // 内存趋势轮次，可调大（如 20）确认泄漏

// ─────────────────────────────────────────────────────────────────────────────
// 工具
// ─────────────────────────────────────────────────────────────────────────────

const log = (...a) => console.log("[r8b]", ...a);
const warn = (...a) => console.warn("[r8b WARN]", ...a);

/** 休眠 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 轮询 URL 直到返回 200 或超时 */
async function waitForUrl(url, { timeoutMs, label }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        log(`${label} 就绪 (${url})`);
        return true;
      }
    } catch {
      // 还没起来
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`${label} 在 ${timeoutMs}ms 内未就绪: ${url}`);
}

/** 启动一个长驻进程（cwd 指定），返回进程句柄 + 退出清理函数 */
function spawnLongRunning({ cwd, cmd, args, logFile, env }) {
  const child = spawn(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    shell: process.platform === "win32", // Windows 上 npm 需要 shell
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (logFile) {
    const logStream = createWriteStream(logFile);
    child.stdout?.pipe(logStream);
    child.stderr?.pipe(logStream);
  }

  child.on("error", (err) => warn(`进程 ${cmd} 启动失败:`, err.message));

  const kill = () => {
    try {
      if (process.platform === "win32") {
        // Windows 上 spawn 的 npm 是 .cmd，需要 taskkill /T /F 树形杀
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          shell: true,
          stdio: "ignore",
        });
      } else {
        child.kill("SIGTERM");
      }
    } catch (e) {
      warn(`kill ${cmd} 失败:`, e.message);
    }
  };

  return { child, kill };
}

/** readline 问答 */
/**
 * 问一个问题。支持两种模式：
 *  1. 环境变量 R8B_ANSWERS（逗号分隔，如 "y,n,y"）：按顺序消费，跳过 stdin。
 *     用于非交互重跑（已采集过报告，用人工答案判定）。
 *  2. stdin 交互问答（默认）。
 */
const PRESET_ANSWERS = (process.env.R8B_ANSWERS ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter((s) => s.length > 0);
let presetIdx = 0;

async function ask(rl, question) {
  if (presetIdx < PRESET_ANSWERS.length) {
    const a = PRESET_ANSWERS[presetIdx++];
    log(`${question}${a}`);
    return a === "y" || a === "yes";
  }
  const answer = (await rl.question(question)).trim().toLowerCase();
  return answer === "y" || answer === "yes";
}

// ─────────────────────────────────────────────────────────────────────────────
// 数据准备
// ─────────────────────────────────────────────────────────────────────────────

function prepareData() {
  if (!existsSync(FIXTURE_DIR)) {
    throw new Error(`fixture 不存在: ${FIXTURE_DIR}`);
  }

  // config.json 单独处理：fixture 不含 config.json，沿用现有或提示
  const configPath = join(RUNTIME_DATA_DIR, "config.json");

  // 备份现有 data/default（若存在）
  let hadExisting = false;
  if (existsSync(RUNTIME_DATA_DIR)) {
    hadExisting = true;
    // 清理旧备份
    if (existsSync(BACKUP_DIR)) rmSync(BACKUP_DIR, { recursive: true, force: true });
    renameSync(RUNTIME_DATA_DIR, BACKUP_DIR);
    log(`已备份现有 data/default → ${BACKUP_DIR}`);
  }

  // 复制 fixture
  mkdirSync(join(BACKEND_DIR, "data"), { recursive: true });
  cpSync(FIXTURE_DIR, RUNTIME_DATA_DIR, { recursive: true });
  log(`已复制 fixture → ${RUNTIME_DATA_DIR}`);

  // config.json：从备份恢复，否则提示
  if (hadExisting && existsSync(join(BACKUP_DIR, "config.json"))) {
    cpSync(join(BACKUP_DIR, "config.json"), configPath);
    log("从备份恢复 config.json");
  } else if (!existsSync(configPath)) {
    warn("data/default 缺少 config.json — 地图渲染通常不需要 LLM 配置，但若交互触发 LLM 会失败。");
    warn("如需 LLM，请先在应用里配置，或手动放 config.json。继续...");
  }

  // 统计节点数
  const nodesDir = join(RUNTIME_DATA_DIR, "nodes");
  let nodeCount = 0;
  if (existsSync(nodesDir)) {
    nodeCount = readdirSync(nodesDir).length;
  }
  log(`fixture 节点文件数: ${nodeCount}`);
}

function restoreData() {
  if (!existsSync(BACKUP_DIR)) return;
  if (existsSync(RUNTIME_DATA_DIR)) {
    rmSync(RUNTIME_DATA_DIR, { recursive: true, force: true });
  }
  renameSync(BACKUP_DIR, RUNTIME_DATA_DIR);
  log("已恢复原 data/default 备份");
}

/**
 * 看门狗自愈：启动时检测上次强杀残留。
 * 判据：BACKUP_DIR 存在（prepareData 备份了但没 restoreData 退出）= 上次非正常退出。
 * 此时 data/default 是 fixture 副本（或部分残留），需恢复备份 + 清 pid 文件。
 * 在 prepareData 之前调用，确保本次启动用干净的原数据再做新备份。
 */
function recoverIfCrashed() {
  if (!existsSync(BACKUP_DIR)) {
    // 无备份残留——但 pid 文件可能在（极端：备份恢复跑了但 pid 没清）
    if (existsSync(PID_FILE)) {
      log("[看门狗] 发现残留 pid 文件（无备份），清理");
      rmSync(PID_FILE, { force: true });
    }
    return;
  }
  warn("[看门狗] 检测到上次非正常退出残留（default.r8b-backup 存在），自愈恢复中...");
  try {
    restoreData();
    log("[看门狗] 已恢复上次残留备份");
  } catch (e) {
    warn("[看门狗] 恢复残留失败:", e.message, "— 请手动恢复：删 data/default + mv data/default.r8b-backup data/default");
  }
  if (existsSync(PID_FILE)) rmSync(PID_FILE, { force: true });
}

/** 写 pid 文件（标记本次运行进行中） */
function writePidFile() {
  try {
    mkdirSync(join(BACKEND_DIR, "data"), { recursive: true });
    writeFileSync(PID_FILE, String(process.pid), "utf-8");
  } catch { /* ignore */ }
}

/** 清 pid 文件（正常退出标记） */
function clearPidFile() {
  try { rmSync(PID_FILE, { force: true }); } catch { /* ignore */ }
}

// ─────────────────────────────────────────────────────────────────────────────
// 资源状态 + 清理（信号 handler 与 finally 共用）
// ─────────────────────────────────────────────────────────────────────────────
/**
 * 模块级资源句柄。提到模块级是为了让信号 handler（SIGINT/SIGTERM）能访问，
 * 否则强杀 / Ctrl+C 时 finally 跑不完，浏览器/进程/数据残留。
 */
const state = {
  browser: null,
  backendProc: null,
  frontendProc: null,
  dataPrepared: false,
  rl: null,
  cleaning: false, // 防止 cleanup 重入
};

/** 同步清理（信号 handler / exit 时用，不能 await）。
 *  浏览器/进程的关闭尽量做，做不了也不阻塞；数据恢复是同步的，必做。 */
function cleanupSync() {
  if (state.cleaning) return;
  state.cleaning = true;
  try { state.browser?.close?.(); } catch { /* ignore */ }
  try { state.backendProc?.kill?.(); } catch { /* ignore */ }
  try { state.frontendProc?.kill?.(); } catch { /* ignore */ }
  if (state.dataPrepared) {
    try { restoreData(); } catch (e) { warn("恢复数据失败:", e.message); }
  }
  try { state.rl?.close?.(); } catch { /* ignore */ }
  clearPidFile();
}

/** async 清理（main finally 用，能 await 浏览器关闭） */
async function cleanupAsync() {
  if (state.cleaning) return;
  state.cleaning = true;
  log("\n[清理] 关闭浏览器 / 停止进程 / 恢复数据...");
  try { if (state.browser) await state.browser.close(); }
  catch (e) { warn("关闭浏览器失败:", e.message); }
  try { state.backendProc?.kill(); } catch (e) { warn("停止 backend 失败:", e.message); }
  try { state.frontendProc?.kill(); } catch (e) { warn("停止 frontend 失败:", e.message); }
  await sleep(1000); // 给进程退出时间
  if (state.dataPrepared) {
    try { restoreData(); } catch (e) { warn("恢复数据失败:", e.message); }
  }
  try { state.rl?.close(); } catch { /* ignore */ }
  clearPidFile();
}

// 信号处理：Ctrl+C（SIGINT）或 kill（SIGTERM）时同步清理后退出。
// Windows 下 SIGTERM 不可靠，但 SIGINT（Ctrl+C）能触发。
// 注意：TaskStop 之类强杀（SIGKILL 等价）信号 handler 也救不了——但 process.exit
// 会触发 'exit' 事件，下面兜底。
process.on("SIGINT", () => {
  log("\n[r8b] 收到 SIGINT（Ctrl+C），清理中...");
  cleanupSync();
  process.exit(130);
});
process.on("SIGTERM", () => {
  log("\n[r8b] 收到 SIGTERM，清理中...");
  cleanupSync();
  process.exit(143);
});
// 进程退出兜底（同步，最后一道防线，确保数据恢复）。
// 注意：'exit' handler 里不能 await、不能异步关浏览器，只能做同步的 restoreData。
process.on("exit", () => {
  if (!state.cleaning && state.dataPrepared) {
    try { restoreData(); } catch { /* ignore */ }
  }
  clearPidFile();
});

// ─────────────────────────────────────────────────────────────────────────────
// 性能指标采集（浏览器上下文）
// ─────────────────────────────────────────────────────────────────────────────

/** 注入长任务观察器 + FPS 采样器 + 内存快照（返回采集句柄） */
async function injectObservers(page) {
  await page.evaluate(() => {
    // 长任务
    window.__r8b_longTasks = [];
    try {
      window.__r8b_ltObs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          window.__r8b_longTasks.push({ duration: e.duration, startTime: e.startTime });
        }
      });
      window.__r8b_ltObs.observe({ type: "longtask", buffered: true });
    } catch (e) {
      // longtask 在某些浏览器/上下文不支持，降级
      window.__r8b_ltUnsupported = String(e);
    }
  });
}

/** 取当前内存快照（MB），不支持时返回 null */
async function snapshotMemory(page) {
  return await page.evaluate(() => {
    const mem = performance.memory;
    if (!mem) return null;
    return {
      usedJSHeapSize: mem.usedJSHeapSize / 1024 / 1024,
      totalJSHeapSize: mem.totalJSHeapSize / 1024 / 1024,
      jsHeapSizeLimit: mem.jsHeapSizeLimit / 1024 / 1024,
    };
  });
}

/** 取长任务列表（不清空） */
async function getLongTasks(page) {
  return await page.evaluate(() => [...(window.__r8b_longTasks ?? [])]);
}

/** 在指定毫秒窗口内采样 FPS（requestAnimationFrame 计数） */
async function sampleFPS(page, ms = FPS_SAMPLE_MS) {
  return await page.evaluate(
    async ([durationMs, frameTarget]) => {
      return await new Promise((resolve) => {
        let frames = 0;
        let started = false;
        let startTs = 0;
        function tick(ts) {
          if (!started) {
            started = true;
            startTs = ts;
          } else {
            frames++;
          }
          if (ts - startTs < durationMs) {
            requestAnimationFrame(tick);
          } else {
            const elapsed = (ts - startTs) / 1000;
            resolve({ fps: elapsed > 0 ? Math.round(frames / elapsed) : 0, frames, elapsed });
          }
        }
        // 给一个目标帧率标记（仅记录用）
        requestAnimationFrame(tick);
      });
    },
    [ms, FPS_FRAME_TARGET]
  );
}

/** 等待地图渲染完成（首个 svg g[data-node-id] 出现） */
async function waitForMapRender(page) {
  await page.goto(FRONTEND_URL, { waitUntil: "domcontentloaded", timeout: WAIT_MAP_RENDER_MS });
  // 首个节点 g 出现即认为 readFullMap 完成 + d3 渲染
  await page
    .locator('svg g[data-node-id]')
    .first()
    .waitFor({ timeout: WAIT_MAP_RENDER_MS });
  // 额外等一拍让布局稳定
  await sleep(500);
}

/** 取 DOM 节点统计 */
async function getDomStats(page) {
  return await page.evaluate(() => {
    const svgNodeGs = document.querySelectorAll('svg g[data-node-id]').length;
    const totalDom = document.getElementsByTagName("*").length;
    return { svgNodeGs, totalDom };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 自动交互序列
// ─────────────────────────────────────────────────────────────────────────────

/** 在地图容器上模拟 wheel 缩放 */
async function autoZoom(page) {
  const svg = page.locator("svg").first();
  const box = await svg.boundingBox();
  if (!box) {
    warn("拿不到 svg boundingBox，跳过缩放");
    return;
  }
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  for (let i = 0; i < 8; i++) {
    await page.mouse.move(cx, cy);
    await page.mouse.wheel(0, i % 2 === 0 ? -300 : 300); // 缩小/放大交替
    await sleep(150);
  }
}

/** 模拟拖拽平移 */
async function autoPan(page) {
  const svg = page.locator("svg").first();
  const box = await svg.boundingBox();
  if (!box) return;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  for (let i = 0; i < 10; i++) {
    await page.mouse.move(cx + (i - 5) * 30, cy + (i - 5) * 20);
    await sleep(60);
  }
  await page.mouse.up();
}

/** 找一个有 expand-btn 的节点，点击切换折叠/展开 */
async function autoToggleExpand(page) {
  const btn = page.locator('svg g[data-node-id] .expand-btn').first();
  if (await btn.count()) {
    await btn.dispatchEvent("click", { bubbles: true });
    await sleep(400);
    // 再点回来
    await btn.dispatchEvent("click", { bubbles: true });
    await sleep(400);
  } else {
    warn("未找到 expand-btn，跳过折叠/展开");
  }
}

/** 双击一个节点切换 focus */
async function autoFocusNode(page) {
  const node = page.locator('svg g[data-node-id]').nth(1); // 避免根
  if (await node.count()) {
    await node.dispatchEvent("dblclick", { bubbles: true });
    await sleep(800);
    // 退出 focus（点"回到全景"）
    const back = page.getByText("回到全景");
    if (await back.count()) {
      await back.click();
      await sleep(400);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────────────────────

async function main() {
  state.rl = createInterface({ input: stdin, output: stdout });

  // 采集结果
  const report = {
    firstRenderMs: null,
    domStats: null,
    longTasks: [],
    fpsSamples: [],
    memSnapshots: [], // 5 次 reload
  };

  try {
    log("=== R8b 真实数据渲染流畅度 / 内存验证 ===");

    // 0. 看门狗自愈：检测上次强杀残留并恢复（在 prepareData 之前）
    recoverIfCrashed();
    writePidFile();

    // 1. 准备数据
    log("[1/9] 准备真实数据...");
    prepareData();
    state.dataPrepared = true;

    // 2. 启动 backend
    log("[2/9] 启动 backend...");
    const backendLog = join(REPO_ROOT, "data", "logs", "r8b-backend.log");
    mkdirSync(join(REPO_ROOT, "data", "logs"), { recursive: true });
    state.backendProc = spawnLongRunning({
      cwd: BACKEND_DIR,
      cmd: process.platform === "win32" ? "npm.cmd" : "npm",
      args: ["run", "dev"],
      logFile: backendLog,
      env: { BACKEND_PORT: String(BACKEND_PORT) },
    });
    await waitForUrl(BACKEND_HEALTH_URL, {
      timeoutMs: WAIT_BACKEND_MS,
      label: "backend",
    });

    // 3. 启动 frontend
    log("[3/9] 启动 frontend dev server...");
    const frontendLog = join(REPO_ROOT, "data", "logs", "r8b-frontend.log");
    state.frontendProc = spawnLongRunning({
      cwd: FRONTEND_DIR,
      cmd: process.platform === "win32" ? "npm.cmd" : "npm",
      args: ["run", "dev"],
      logFile: frontendLog,
      env: {},
    });
    await waitForUrl(`http://localhost:${FRONTEND_PORT}/`, {
      timeoutMs: WAIT_FRONTEND_MS,
      label: "frontend",
    });

    // 4. 启动浏览器
    log("[4/9] 启动 Playwright chromium（可见）...");
    state.browser = await chromium.launch({ headless: false });
    const page = await state.browser.newPage();

    // 5. 注入观察器 + 打开应用
    log("[5/9] 打开应用 + 注入性能观察器...");
    await injectObservers(page);
    const t0 = Date.now();
    await waitForMapRender(page);
    report.firstRenderMs = Date.now() - t0;

    // 6. 基础指标
    log("[6/9] 采集基础性能指标...");
    report.domStats = await getDomStats(page);
    report.longTasks = await getLongTasks(page);

    // 7. 自动交互 + FPS 采样
    log("[7/9] 自动执行交互序列（缩放/平移/折叠/focus）...");
    // 交互前先采一帧静息 FPS
    report.fpsSamples.push({ phase: "idle", ...(await sampleFPS(page, FPS_SAMPLE_MS)) });

    await autoZoom(page);
    report.fpsSamples.push({ phase: "zoom", ...(await sampleFPS(page, FPS_SAMPLE_MS)) });

    await autoPan(page);
    report.fpsSamples.push({ phase: "pan", ...(await sampleFPS(page, FPS_SAMPLE_MS)) });

    await autoToggleExpand(page);
    report.fpsSamples.push({ phase: "expand", ...(await sampleFPS(page, FPS_SAMPLE_MS)) });

    await autoFocusNode(page);
    report.fpsSamples.push({ phase: "focus", ...(await sampleFPS(page, FPS_SAMPLE_MS)) });

    // 8. N 次 reload 内存趋势
    log(`[8/9] ${RELOAD_ROUNDS} 次 reload 采内存水位...`);
    for (let i = 0; i < RELOAD_ROUNDS; i++) {
      await page.reload({ waitUntil: "domcontentloaded", timeout: WAIT_MAP_RENDER_MS });
      await page
        .locator('svg g[data-node-id]')
        .first()
        .waitFor({ timeout: WAIT_MAP_RENDER_MS });
      await sleep(800); // 等 GC + 渲染稳定
      const mem = await snapshotMemory(page);
      report.memSnapshots.push({ reload: i + 1, mem });
    }

    // 9. 输出报告 + 问答
    log("[9/9] 输出性能报告 → 人工确认");
    printReport(report);

    // ── collect-only 模式：写报告 JSON 后退出，不问答 ──
    // 用于非交互采集：先 node ... R8B_COLLECT_ONLY=1 跑出报告，人工看完给答案，
    // 再 node ... R8B_JUDGE_REPORT=<path> R8B_ANSWERS=y,n,y 判定（秒级，不重启应用）。
    if (process.env.R8B_COLLECT_ONLY === "1") {
      const reportFile = join(REPO_ROOT, "data", "logs", "r8b-report.json");
      mkdirSync(join(REPO_ROOT, "data", "logs"), { recursive: true });
      writeFileSync(reportFile, JSON.stringify(report, null, 2), "utf-8");
      log(`\n[collect-only] 报告已写入 ${reportFile}`);

      // 可选：保留浏览器 + 服务，让人手动操作体感
      if (process.env.R8B_KEEP_BROWSER === "1") {
        log(`\n[keep-browser] 浏览器 + backend + frontend 保持运行中。`);
        log(`[keep-browser] 请在可见浏览器窗口里手动操作（缩放/平移/折叠/双击），体感是否流畅。`);
        log(`[keep-browser] 应用地址: ${FRONTEND_URL}`);
        log(`[keep-browser] 操作完后回到这里按 Enter，脚本会关闭并清理。`);
        // 此时 rl 还没创建（collect-only 提前于问答），临时建一个读回车
        const waitRl = createInterface({ input: stdin, output: stdout });
        await waitRl.question("");
        waitRl.close();
      }

      log(`\n[collect-only] 跳过问答，退出。`);
      return;
    }

    // ── 人判断 ──
    const longestLT = report.longTasks.reduce((m, t) => Math.max(m, t.duration), 0);
    const avgFps = Math.round(
      report.fpsSamples.reduce((s, f) => s + f.fps, 0) / report.fpsSamples.length
    );

    const q1 = await ask(
      state.rl,
      `\nQ1: 首次渲染 ${report.firstRenderMs}ms，长任务 ${report.longTasks.length} 个（最长 ${Math.round(longestLT)}ms），FPS 平均 ${avgFps}。可接受吗？(y/n) `
    );

    const memSeries = report.memSnapshots
      .map((s) => (s.mem ? s.mem.usedJSHeapSize.toFixed(1) : "n/a"))
      .join(", ");
    // 自动计算趋势（参考）
    const memVals = report.memSnapshots
      .map((s) => s.mem?.usedJSHeapSize)
      .filter((v) => typeof v === "number");
    let autoLeak = null;
    if (memVals.length >= 2) {
      const delta = memVals[memVals.length - 1] - memVals[0];
      const perReload = delta / (memVals.length - 1);
      autoLeak = { deltaMB: delta, perReloadMB: perReload };
    }
    const q2Hint = autoLeak
      ? `（自动估算：总变化 ${autoLeak.deltaMB.toFixed(1)}MB，平均每次 ${autoLeak.perReloadMB.toFixed(1)}MB；>+${MEM_LEAK_SLOPE_WARN}MB/次为可疑）`
      : "（performance.memory 不可用，请凭数据判断）";
    const q2 = await ask(
      state.rl,
      `\nQ2: 5 次刷新内存水位（usedJSHeapSize MB）：[${memSeries}] ${q2Hint}\n   趋势是否持续上涨（泄漏）？(y=是泄漏 / n=否) `
    );

    // Q3：自动交互若已执行，问视觉体感；否则提示手动操作
    log("\n请在可见浏览器窗口里手动操作一遍（缩放/平移/折叠/双击），体感是否流畅。");
    log("（脚本这边已采集自动交互阶段的 FPS，但人的视觉体感更准）");
    const q3 = await ask(state.rl, "Q3: 交互（缩放/平移/折叠）过程中，你视觉上感觉流畅吗？(y/n) ");

    // ── 结论 ──
    const passed = q1 && !q2 && q3;
    log("\n========================================");
    log(passed ? "R8b 通过" : "R8b 失败");
    log(`依据：`);
    log(`  - 首次渲染 ${report.firstRenderMs}ms（阈值参考 3000ms）`);
    log(`  - 长任务 ${report.longTasks.length} 个，最长 ${Math.round(longestLT)}ms`);
    log(`  - FPS 平均 ${avgFps}（阈值参考 50）`);
    log(`  - 内存趋势：${q2 ? "人工判定持续上涨（疑似泄漏）" : "人工判定稳定"}`);
    log(`  - 交互体感：${q3 ? "流畅" : "卡顿"}`);
    log(`  - 人工确认：Q1=${q1 ? "可接受" : "不可接受"} Q2=${q2 ? "泄漏" : "无泄漏"} Q3=${q3 ? "流畅" : "卡顿"}`);
    log("========================================");
  } catch (err) {
    warn("主流程出错:", err?.message ?? err);
    if (err?.stack) console.error(err.stack);
    throw err;
  } finally {
    // 清理（与信号 handler 共用 cleanupAsync）
    await cleanupAsync();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 报告打印
// ─────────────────────────────────────────────────────────────────────────────

function printReport(report) {
  console.log("\n╔════════════════════ R8b 性能报告 ════════════════════╗");
  console.log(`║ 首次渲染耗时: ${report.firstRenderMs} ms`);
  if (report.domStats) {
    console.log(`║ 地图节点 g 数: ${report.domStats.svgNodeGs}`);
    console.log(`║ DOM 总元素数:  ${report.domStats.totalDom}`);
  }
  const longest = report.longTasks.reduce((m, t) => Math.max(m, t.duration), 0);
  console.log(
    `║ 长任务: ${report.longTasks.length} 个（最长 ${Math.round(longest)} ms，阈值 ${LONG_TASK_WARN_MS}ms）`
  );
  if (report.longTasks.length) {
    const over = report.longTasks.filter((t) => t.duration > LONG_TASK_WARN_MS).length;
    console.log(`║   其中 > ${LONG_TASK_WARN_MS}ms 的: ${over} 个`);
  }
  console.log("║ FPS 采样:");
  for (const s of report.fpsSamples) {
    console.log(`║   ${s.phase.padEnd(8)} ${s.fps} fps (${s.frames} frames / ${s.elapsed.toFixed(2)}s)`);
  }
  console.log("║ 内存水位（5 次 reload, usedJSHeapSize MB）:");
  for (const s of report.memSnapshots) {
    const m = s.mem ? `${s.mem.usedJSHeapSize.toFixed(2)} MB` : "n/a";
    console.log(`║   reload #${s.reload}: ${m}`);
  }
  console.log("╚══════════════════════════════════════════════════════╝\n");
}

// ─────────────────────────────────────────══════════════════════════════════
// 启动
// ─────────────────────────────────────────══════════════════════════════════

main().catch((err) => {
  console.error("[r8b] 致命错误，退出:", err);
  process.exit(1);
});
