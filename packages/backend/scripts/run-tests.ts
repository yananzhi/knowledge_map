/**
 * run-tests.ts — Cross-platform test runner
 *
 * Replaces shell `$(find ...)` patterns in package.json scripts.
 * Discovers .test.ts files via fs.readdir and spawns node --test.
 *
 * Usage:
 *   node --import tsx scripts/run-tests.ts [--scope <scope>] [--real-mode <mode>] [--test-concurrency <n>]
 *
 * 并发录制不保真（06 对照实验：node --test 默认并发会让部分录制回放不保真，
 * 单独重录后立刻回放 pass，并发录制时回放红）⇒ **写盘的真实模式**（record / refresh）
 * 未显式传 --test-concurrency 时默认串行（=1），判定见 src/test-cases/_runner/real-concurrency.ts。
 * mock/smoke 与只读模式（mixed / only-cached / force-real）语义不变。
 * Scopes:
 *   mock        (default) — src/agents, src/routes, src/services, src/test-cases (excl test-real)
 *   cases                — src/test-cases only
 *   real                 — src/test-real only (requires --real-mode)
 *   real:replay          — 真机里「用录制框架」的那半（可 0 token 回放/重锚，refresh 只跑这半）
 *   real:live            — 真机里「直连真机」的那半（resolveRealLLMConfig，无视 --real-mode，慢且烧 token）
 *   all                  — all src test files (incl test-real)
 *   manifest             — files listed in scripts/smoke.manifest.json (backend array)
 *   precommit            — mock minus files listed in scripts/full.manifest.json (Pre-Commit fast suite)
 *   full-only            — files listed in scripts/full.manifest.json (Full Test long suite)
 *   mock-slow            — complement of manifest within mock scope (Smoke Slow)
 *
 * Options:
 *   --real-mode <mode>   mixed-cache-test | only-cached | refresh | force-real | force-real-and-record
 *   --test-concurrency <n>
 *   --skip-refreshed     仅 refresh / only-cached 生效：跳过「所有 case 的 sidecar 都已重锚」
 *                        的回放型文件（断点续跑；判断依据 = sidecar mtime 严格新于 src/agents 源码）
 */

import { spawn } from "node:child_process";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveEffectiveConcurrency } from "../src/test-cases/_runner/real-concurrency.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKEND_ROOT = path.resolve(__dirname, "..");
const PROJECT_ROOT = path.resolve(BACKEND_ROOT, "..", "..");
const MANIFEST_PATH = path.join(PROJECT_ROOT, "scripts", "smoke.manifest.json");
const FULL_MANIFEST_PATH = path.join(PROJECT_ROOT, "scripts", "full.manifest.json");

// Every backend test process must use the project-local browser runtime.
// (scripts/test.mjs also sets these; this covers direct `npm run test:*`.)
const BROWSER_RUNTIME_DIR = path.join(PROJECT_ROOT, "vendor", "ms-playwright");
if (!process.env.KW_PLAYWRIGHT_BROWSERS_PATH) {
  process.env.KW_PLAYWRIGHT_BROWSERS_PATH = BROWSER_RUNTIME_DIR;
}
process.env.PLAYWRIGHT_BROWSERS_PATH = process.env.KW_PLAYWRIGHT_BROWSERS_PATH;

if (process.version !== "v20.19.1" && process.env.KW_SKIP_NODE_CHECK !== "1") {
  console.warn(
    `[run-tests] WARNING: expected Node v20.19.1, current is ${process.version}. ` +
      `Use "$LOCALAPPDATA/nvm/v20.19.1/node.exe" or set KW_SKIP_NODE_CHECK=1.`,
  );
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

interface Args {
  scope:
    | "mock"
    | "cases"
    | "real"
    | "real:replay"
    | "real:live"
    | "all"
    | "manifest"
    | "precommit"
    | "full-only"
    | "mock-slow"
    | "browser";
  realMode?: string;
  concurrency?: number;
  /** 断点续跑：跳过「所有 case 的 sidecar 都已重锚」的回放型文件（仅 refresh / only-cached 有意义）。 */
  skipRefreshed: boolean;
}

function parseArgs(argv: string[]): Args {
  const scopeIdx = argv.indexOf("--scope");
  const scope: Args["scope"] = scopeIdx !== -1 ? (argv[scopeIdx + 1] as Args["scope"]) : "mock";

  const realModeIdx = argv.indexOf("--real-mode");
  const realMode = realModeIdx !== -1 ? argv[realModeIdx + 1] : undefined;

  const concurrencyIdx = argv.indexOf("--test-concurrency");
  const concurrency = concurrencyIdx !== -1 ? parseInt(argv[concurrencyIdx + 1], 10) : undefined;

  return { scope, realMode, concurrency, skipRefreshed: argv.includes("--skip-refreshed") };
}

// ---------------------------------------------------------------------------
// File discovery — replaces $(find ...)
// ---------------------------------------------------------------------------

export async function discoverTestFiles(dirs: string[], excludeDirs: string[] = [], maxDepth?: number): Promise<string[]> {
  const files: string[] = [];
  const backendSrcDepth = BACKEND_ROOT.split(path.sep).length + 1; // depth of "src" dir

  async function walk(dir: string, currentDepth: number): Promise<void> {
    if (maxDepth !== undefined && currentDepth > backendSrcDepth + maxDepth) return;

    let entries;
    try {
      entries = await fse.readdir(dir, { withFileTypes: true });
    } catch {
      return; // skip unreadable dirs
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const normalizedPath = fullPath.split(path.sep).join("/");
        if (excludeDirs.some(ex => normalizedPath.includes(ex))) continue;
        await walk(fullPath, currentDepth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
        files.push(fullPath);
      }
    }
  }

  for (const dir of dirs) {
    const absDir = path.resolve(BACKEND_ROOT, dir);
    await walk(absDir, backendSrcDepth);
  }

  return [...new Set(files)].sort();
}

// ---------------------------------------------------------------------------
// Scope → directory mappings
// ---------------------------------------------------------------------------

function getDirsForScope(scope: Args["scope"]): { dirs: string[]; exclude: string[]; maxDepth?: number } {
  switch (scope) {
    case "mock":
      return {
        dirs: ["src/agents", "src/routes", "src/services", "src/test-cases", "src"],
        exclude: ["src/test-real"],
        maxDepth: 2,
      };
    case "cases":
      return { dirs: ["src/test-cases"], exclude: [] };
    case "real":
    // real:replay / real:live 与 real 同一目录，随后按「是否使用录制框架」分流
    case "real:replay":
    case "real:live":
      return { dirs: ["src/test-real"], exclude: [] };
    case "all":
      return { dirs: ["src"], exclude: [] };
    case "manifest":
    case "precommit":
    case "full-only":
    case "mock-slow":
    case "browser":
      // Manifest/browser scopes use the same discovery as mock, then filter.
      return {
        dirs: ["src/agents", "src/routes", "src/services", "src/test-cases", "src"],
        exclude: ["src/test-real"],
        maxDepth: 2,
      };
    default:
      return { dirs: ["src"], exclude: ["src/test-real"], maxDepth: 2 };
  }
}

// ---------------------------------------------------------------------------
// Manifest loading and validation
// ---------------------------------------------------------------------------

interface SmokeManifest {
  version: number;
  backend: string[];
  frontend: string[];
}

interface FullManifest {
  version: number;
  backend: string[];
  frontend: string[];
}

function loadManifest(): SmokeManifest {
  if (!fse.existsSync(MANIFEST_PATH)) {
    throw new Error(`Smoke manifest not found: ${MANIFEST_PATH}`);
  }
  const raw = fse.readJsonSync(MANIFEST_PATH);
  return raw as SmokeManifest;
}

function loadFullManifest(): FullManifest {
  if (!fse.existsSync(FULL_MANIFEST_PATH)) {
    throw new Error(`Full Test manifest not found: ${FULL_MANIFEST_PATH}`);
  }
  const raw = fse.readJsonSync(FULL_MANIFEST_PATH);
  return raw as FullManifest;
}

/**
 * Validate manifest paths against the discovered set of test files.
 * Rules:
 *   1. Normalize to forward slashes
 *   2. Every manifest entry must match a discovered file (no typos/escapes)
 *   3. At least `minCount` files (sanity threshold against empty/truncated lists)
 */
function validateFileList(
  label: string,
  manifestFiles: string[],
  discoveredFiles: string[],
  minCount: number,
): string[] {
  const discoveredSet = new Set(
    discoveredFiles.map(f => path.relative(BACKEND_ROOT, f).split(path.sep).join("/")),
  );

  const normalized = manifestFiles.map(f => f.split(path.sep).join("/"));

  // Rule 2: every entry must exist in discovered set
  const missing = normalized.filter(f => !discoveredSet.has(f));
  if (missing.length > 0) {
    throw new Error(
      `${label} contains ${missing.length} file(s) not found in mock test discovery:\n  ${missing.join("\n  ")}`,
    );
  }

  // Rule 3: minimum count
  if (normalized.length < minCount) {
    throw new Error(
      `${label} has only ${normalized.length} backend files; minimum is ${minCount}`,
    );
  }

  return normalized;
}

function validateManifest(manifestFiles: string[], discoveredFiles: string[]): string[] {
  return validateFileList("Manifest", manifestFiles, discoveredFiles, 20);
}

// ---------------------------------------------------------------------------
// 真机分流（replay / live）与断点续跑
//
// 动机（2026-10-16 实测）：`--scope real` 混装两类文件——
//   · replay：用录制框架（runRealCase*），refresh 只重锚 sidecar，回放近乎 0 token；
//   · live  ：直连真机（resolveRealLLMConfig()），**无视 realMode**，`l4-*` 单文件 20min~2h。
// 混跑时 live 会把「0 token 刷新」拖成数小时并撞上高峰期；又因 runner 每次从第一个文件
// 开始，被截断时永远停在同一点，尾巴（如 prereq-sample-* 共 40 个 case）两轮都跑不到。
// ---------------------------------------------------------------------------

/**
 * 去掉块注释与整行行注释。
 * 分流必须看**实际调用**：真实踩坑——`m0-cache-probe-real.test.ts` 的注释里写了
 * "不走 runRealCase/data-test 隔离"，人肉 grep 因此把它误当回放型并真打了 2 次 LLM。
 */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\*)/.test(line))
    .join("\n");
}

export interface RealFileEntry {
  readonly path: string;
  readonly text: string;
}

/** 真机文件二分：replay（可回放/重锚）vs live（直连真机）。依据去注释后的 import 或调用。 */
export function classifyRealTestFiles(entries: readonly RealFileEntry[]): { replay: string[]; live: string[] } {
  const replay: string[] = [];
  const live: string[] = [];
  for (const entry of entries) {
    const code = stripComments(entry.text);
    const usesRecordingFramework =
      /\bimport\s*(?:type\s*)?\{[^}]*\b(?:runRealCase|runRealCaseAndSaveOnPass)\b[^}]*\}\s*from\s*["'][^"']*_helpers[^"']*["']/.test(code) ||
      /\b(?:runRealCase|runRealCaseAndSaveOnPass)\s*\(/.test(code);
    (usesRecordingFramework ? replay : live).push(entry.path);
  }
  return { replay, live };
}

/** 抓 `runRealCase("id")` / `runRealCaseAndSaveOnPass("id", ...)` 里的字面量 caseId（变量 id 抓不到）。 */
export function caseIdsOfText(text: string): string[] {
  const code = stripComments(text);
  const ids = new Set<string>();
  for (const m of code.matchAll(/\brunRealCase(?:AndSaveOnPass)?\(\s*["']([^"']+)["']/g)) ids.add(m[1]);
  return [...ids];
}

/** sidecar 严格新于「影响 header 的源码」⇒ 该 case 已重锚，无需再刷。 */
export function isCaseFresh(sidecarMtimeMs: number | null, newestSourceMtimeMs: number): boolean {
  return sidecarMtimeMs !== null && sidecarMtimeMs > newestSourceMtimeMs;
}

/**
 * 断点续跑：只保留「还有 case 没重锚」的文件。
 * 解析不出 caseId（变量 id 形式）⇒ **保守保留**，绝不静默跳过没治过的用例。
 */
export function selectStaleReplayFiles(
  entries: readonly { readonly path: string; readonly caseIds: readonly string[] }[],
  sidecarMtimeMsByCaseId: Readonly<Record<string, number | null>>,
  newestSourceMtimeMs: number,
): string[] {
  const stale: string[] = [];
  for (const entry of entries) {
    if (entry.caseIds.length === 0) {
      stale.push(entry.path);
      continue;
    }
    const allFresh = entry.caseIds.every((id) =>
      isCaseFresh(sidecarMtimeMsByCaseId[id] ?? null, newestSourceMtimeMs),
    );
    if (!allFresh) stale.push(entry.path);
  }
  return stale;
}

/** header 相关源码（工具 schema / system prompt / skill 定义）都在 src/agents 下，取其最新 mtime。 */
function newestHeaderSourceMtimeMs(): number {
  let newest = 0;
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = fse.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        try {
          const m = fse.statSync(full).mtimeMs;
          if (m > newest) newest = m;
        } catch {
          // 读不到就跳过（不影响"保守多刷"方向）
        }
      }
    }
  };
  walk(path.join(BACKEND_ROOT, "src", "agents"));
  return newest;
}

/** 某 case 的 sidecar mtime（缺失 ⇒ null ⇒ 视为不新鲜）。 */
function sidecarMtimeMsOf(caseId: string): number | null {
  const p = path.join(BACKEND_ROOT, "src", "test-cases", caseId, "tool-schemas.expected.json");
  try {
    return fse.statSync(p).mtimeMs;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv);
  const { dirs, exclude, maxDepth } = getDirsForScope(args.scope);

  const allFiles = await discoverTestFiles(dirs, exclude, maxDepth);

  if (allFiles.length === 0) {
    console.log("No test files found.");
    process.exit(0);
  }

  let testFiles: string[];
  let scopeLabel = args.scope;

  if (args.scope === "manifest") {
    const manifest = loadManifest();
    const validated = validateManifest(manifest.backend, allFiles);
    // Convert validated relative paths back to absolute for spawning
    testFiles = validated.map(f => path.resolve(BACKEND_ROOT, f));
    scopeLabel = `manifest (${testFiles.length} files)`;
  } else if (args.scope === "precommit") {
    const manifest = loadManifest();
    const validatedSmoke = validateManifest(manifest.backend, allFiles);
    const full = loadFullManifest();
    const validatedFull = validateFileList(
      "Full manifest (backend)",
      full.backend ?? [],
      allFiles,
      20,
    );
    const smokeSet = new Set(validatedSmoke);
    const overlap = validatedFull.filter(f => smokeSet.has(f));
    if (overlap.length > 0) {
      throw new Error(
        `Smoke and Full manifests overlap (${overlap.length} file(s)); a test cannot be in both:\n  ${overlap.join("\n  ")}`,
      );
    }
    const fullSet = new Set(validatedFull);
    testFiles = allFiles.filter(f => {
      const rel = path.relative(BACKEND_ROOT, f).split(path.sep).join("/");
      return !fullSet.has(rel);
    });
    scopeLabel = `precommit (${testFiles.length} files)`;
  } else if (args.scope === "full-only") {
    const full = loadFullManifest();
    const validated = validateFileList(
      "Full manifest (backend)",
      full.backend ?? [],
      allFiles,
      20,
    );
    testFiles = validated.map(f => path.resolve(BACKEND_ROOT, f));
    scopeLabel = `full-only (${testFiles.length} files)`;
  } else if (args.scope === "mock-slow") {
    const manifest = loadManifest();
    const manifestSet = new Set(
      validateManifest(manifest.backend, allFiles),
    );
    // Complement: discovered files NOT in manifest
    testFiles = allFiles.filter(f => {
      const rel = path.relative(BACKEND_ROOT, f).split(path.sep).join("/");
      return !manifestSet.has(rel);
    });
    scopeLabel = `mock-slow (${testFiles.length} files)`;
  } else if (args.scope === "browser") {
    const wanted = new Set<string>(BROWSER_TEST_FILES);
    const found = new Map<string, string>();
    for (const file of allFiles) {
      found.set(path.relative(BACKEND_ROOT, file).split(path.sep).join("/"), file);
    }
    const missing = [...wanted].filter((rel) => !found.has(rel));
    if (missing.length > 0) {
      throw new Error(
        `browser scope references missing test file(s):\n${missing.map((m) => `  - ${m}`).join("\n")}`,
      );
    }
    testFiles = BROWSER_TEST_FILES.map((rel) => found.get(rel) as string);
    scopeLabel = `browser (${testFiles.length} files)`;
  } else {
    testFiles = allFiles;
  }

  // 真机分流：real:replay / real:live（real 保持两类都跑，向后兼容）
  if (args.scope === "real:replay" || args.scope === "real:live") {
    const classified = classifyRealTestFiles(
      testFiles.map((f) => ({ path: f, text: fse.readFileSync(f, "utf-8") })),
    );
    const keep = new Set(args.scope === "real:replay" ? classified.replay : classified.live);
    testFiles = testFiles.filter((f) => keep.has(f));
    scopeLabel = `${args.scope} (${testFiles.length} files)`;
  }

  // 断点续跑：跳过「所有 case 的 sidecar 都已重锚」的回放型文件
  if (args.skipRefreshed) {
    if (args.realMode !== "refresh" && args.realMode !== "only-cached") {
      console.warn(`[run-tests] --skip-refreshed 只在 refresh / only-cached 下有意义（当前 real-mode: ${args.realMode ?? "default"}），本次忽略`);
    } else {
      const entries = testFiles.map((f) => ({
        path: f,
        caseIds: caseIdsOfText(fse.readFileSync(f, "utf-8")),
      }));
      const mtimes: Record<string, number | null> = {};
      for (const e of entries) {
        for (const id of e.caseIds) {
          if (!(id in mtimes)) mtimes[id] = sidecarMtimeMsOf(id);
        }
      }
      const newestSource = newestHeaderSourceMtimeMs();
      const keep = new Set(selectStaleReplayFiles(entries, mtimes, newestSource));
      const skipped = testFiles.length - keep.size;
      testFiles = testFiles.filter((f) => keep.has(f));
      scopeLabel = `${scopeLabel} [skip-refreshed: 跳过 ${skipped} 个已重锚文件]`;
    }
  }

  if (testFiles.length === 0) {
    console.log(`No test files for scope: ${args.scope}`);
    process.exit(0);
  }

  // Build node --test command (flags only; files come from per-chunk spawn below)
  // --test-force-exit：大量测试会触发 fire-and-forget 后台任务（标题生成、guidance 等），
  // 测试/hook 全部结束后残留 timer 会把进程拖到几十秒甚至数分钟才退出（实测 R5 单测
  // 5.6s 完成但进程挂 240s+）。测试断言已全部 await/收尾，不在退出阶段等待残留句柄。
  const nodeArgs = ["--import", "tsx", "--test", "--test-force-exit"];
  // H-串行（2026-09-21，P0-4 收口）：写盘的真实模式（record/refresh）默认串行，
  // 防并发录制不保真；判定逻辑抽到 real-concurrency.ts 由单测锁定。
  const effectiveConcurrency = resolveEffectiveConcurrency(args.scope, args.realMode, args.concurrency);
  if (effectiveConcurrency !== undefined) {
    nodeArgs.push("--test-concurrency", String(effectiveConcurrency));
  }
  const relativeFiles = testFiles.map(f => path.relative(BACKEND_ROOT, f));

  const env: Record<string, string> = { ...process.env as Record<string, string> };
  if (args.realMode) {
    env.TEST_REAL_MODE = args.realMode;
  }

  console.log(`Running ${testFiles.length} test file(s) [scope: ${scopeLabel}${args.realMode ? `, real-mode: ${args.realMode}` : ""}${effectiveConcurrency !== undefined ? `, concurrency: ${effectiveConcurrency}` : ""}]`);

  // 分块串行 spawn：746 个文件拼一行超 Windows 32k 命令行上限（spawn ENAMETOOLONG，
  // P2 到达悬崖边）。每块 ≤150 文件（≈9k 字符），exit code 按"任一块红即红"聚合。
  // test.mjs 只看进程 exit code，不解析 TAP，多段 TAP 头只影响人读。
  //
  // 重型隔离：真 chromium 文件单独成块串行跑（--test-concurrency=1）且放最后。
  // 根因：14 个真浏览器文件（S7 集成动辄单文件 4 分钟）与全量文件抢 CPU，
  // 15s 页面导航在高负载下超时 → capture/S7/C1 随机红。串行后零争抢。
  const CHUNK_SIZE = 150;
  const { normalFiles, heavyFiles } = splitHeavyBrowserFiles(relativeFiles);
  const chunks: Array<{ files: string[]; serial: boolean }> = [];
  for (let i = 0; i < normalFiles.length; i += CHUNK_SIZE) {
    chunks.push({ files: normalFiles.slice(i, i + CHUNK_SIZE), serial: false });
  }
  if (heavyFiles.length > 0) {
    chunks.push({ files: heavyFiles, serial: true });
  }
  let failed = false;
  for (const [index, chunk] of chunks.entries()) {
    if (chunks.length > 1) {
      console.log(`[chunk ${index + 1}/${chunks.length}] ${chunk.files.length} file(s)${chunk.serial ? " (browser-serial)" : ""}`);
    }
    // serial 块强制 =1：先剔除 nodeArgs 里可能已有的 --test-concurrency（record/refresh
    // 默认串行 + 显式传参两种来源），避免重复传参语义不明。
    let args = [...nodeArgs, ...chunk.files];
    if (chunk.serial) {
      const stripped: string[] = [];
      for (let i = 0; i < nodeArgs.length; i++) {
        if (nodeArgs[i] === "--test-concurrency") {
          i++;
          continue;
        }
        stripped.push(nodeArgs[i]);
      }
      args = [...stripped, "--test-concurrency", "1", ...chunk.files];
    }
    const code: number = await new Promise((resolve) => {
      const child = spawn(process.execPath, args, {
        cwd: BACKEND_ROOT,
        env,
        stdio: "inherit",
      });
      child.on("close", (c) => resolve(c ?? 1));
      child.on("error", () => resolve(1));
    });
    if (code !== 0) failed = true;
  }
  process.exit(failed ? 1 : 0);
}

/**
 * 真 chromium 测试文件清单（相对 BACKEND_ROOT，POSIX 分隔）。
 * 判定标准：测试里调 openBrowserSession/chromium.launch/capturePage 真实现。
 * 新增真浏览器测试文件时必须同步加到这里，否则：
 *   - `--scope browser` 不会跑它
 *   - 全量跑时可能回落全并发池随机红
 */
export const BROWSER_TEST_FILES: readonly string[] = [
  "src/agents/agent-flow.html-validation.test.ts",
  "src/agents/page-cdn-acceptance.test.ts",
  "src/agents/validate-html.test.ts",
  "src/agents/validate-html-viz-intent.test.ts",
  "src/agents/visual-review/pipeline/integration.test.ts",
  "src/agents/visual-review/browser-availability.test.ts",
  "src/agents/visual-review/capture/browser.test.ts",
  "src/agents/visual-review/capture/capture-page.test.ts",
  "src/agents/visual-review/capture/code-and-encode.test.ts",
  "src/agents/visual-review/capture/frames.test.ts",
  "src/agents/visual-review/capture/interact.test.ts",
  "src/agents/visual-review/capture/load-page.test.ts",
  "src/agents/visual-review/capture/montage-persist.test.ts",
  "src/agents/visual-review/capture/net-policy.test.ts",
  "src/agents/visual-review/capture/review-fixes.test.ts",
  "src/agents/visual-review/capture/targets.test.ts",
];

const HEAVY_BROWSER_FILES: ReadonlySet<string> = new Set(BROWSER_TEST_FILES);

/** 纯函数（可单测）：按重型清单拆分文件表。 */
export function splitHeavyBrowserFiles(relativeFiles: readonly string[]): {
  normalFiles: string[];
  heavyFiles: string[];
} {
  const normalFiles: string[] = [];
  const heavyFiles: string[] = [];
  for (const f of relativeFiles) {
    (HEAVY_BROWSER_FILES.has(f.replace(/\\/g, "/")) ? heavyFiles : normalFiles).push(f);
  }
  return { normalFiles, heavyFiles };
}

// 直接执行才跑；import（单测取 splitHeavyBrowserFiles）时无副作用。
const invokedDirectly = (() => {
  try {
    if (!process.argv[1]) return false;
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
})();
if (invokedDirectly) {
  main().catch((err) => {
    console.error("run-tests.ts error:", err);
    process.exit(1);
  });
}
