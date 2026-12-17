/**
 * playwright-runtime.ts — 工程内 Playwright / Chromium 运行时的唯一解析入口。
 *
 * 目标：开发、测试、源码部署、Electron 发布都从**工程内**取浏览器，
 * 不再依赖 `%LOCALAPPDATA%\ms-playwright` 这种"当前机器/当前用户"的全局缓存。
 *
 * 约定：
 *   - 启动器（start.sh / Electron fork / 测试入口）设置
 *     `KW_PLAYWRIGHT_BROWSERS_PATH`，显式声明运行时目录；
 *   - 若声明了但目录/exe 无效，状态是 `missing`，**不回退**用户缓存；
 *   - 未声明时按候选路径找 `vendor/ms-playwright`（源码/测试），
 *     再退到标准 `PLAYWRIGHT_BROWSERS_PATH`，最后才是 Playwright 默认缓存（仅开发）。
 *
 * 关键：Playwright 的 registryDirectory 是**模块加载时**计算的常量，所以本模块
 * 必须在第一次 `import("playwright")` 之前调用 `ensurePlaywrightRuntime()`。
 * 本模块自身不 import playwright，只读 package.json / browsers.json / 文件系统。
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { logInfo, logWarn } from "./logger.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const requireFromHere = createRequire(import.meta.url);

const MANIFEST_NAME = "browser-runtime.json";
const BROWSER_NAME = "chromium-headless-shell";

/** 与 scripts/provision-playwright-runtime.mjs 保持同一张表。 */
const EXECUTABLE_PATHS: Readonly<Record<string, readonly string[]>> = {
  "win32-x64": ["chrome-headless-shell-win64", "chrome-headless-shell.exe"],
  "darwin-arm64": ["chrome-headless-shell-mac-arm64", "chrome-headless-shell"],
  "darwin-x64": ["chrome-headless-shell-mac-x64", "chrome-headless-shell"],
  "linux-x64": ["chrome-headless-shell-linux64", "chrome-headless-shell"],
  "linux-arm64": ["chrome-headless-shell-linux64", "chrome-headless-shell"],
};

export interface BrowserRuntimeManifest {
  readonly schemaVersion: number;
  readonly browser: string;
  readonly playwrightVersion: string;
  readonly revision: string;
  readonly platform: string;
  readonly arch: string;
  readonly executableRelPath: string;
  readonly installedAt: string;
  readonly source: string;
}

export type PlaywrightRuntimeStatus =
  | {
      readonly kind: "bundled";
      readonly dir: string;
      readonly manifest: BrowserRuntimeManifest | null;
      readonly executable: string;
      readonly revision: string;
    }
  | {
      readonly kind: "override";
      readonly dir: string;
      readonly manifest: BrowserRuntimeManifest | null;
      readonly executable: string;
      readonly revision: string;
    }
  | { readonly kind: "user-cache"; readonly dir: null }
  | {
      readonly kind: "missing";
      readonly expectedDir: string;
      readonly expectedExe: string;
      readonly detail: string;
    }
  | {
      readonly kind: "revision-mismatch";
      readonly dir: string;
      readonly expectedRevision: string;
      readonly foundRevision: string;
    }
  | { readonly kind: "playwright-missing"; readonly detail: string };

interface ResolvedPackage {
  readonly dir: string;
  readonly version: string;
}

let cachedStatus: PlaywrightRuntimeStatus | null = null;
let loggedOnce = false;

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function resolvePackage(name: string): ResolvedPackage | null {
  try {
    const packageJson = requireFromHere.resolve(`${name}/package.json`);
    const raw = fs.readFileSync(packageJson, "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return {
      dir: path.dirname(packageJson),
      version: typeof parsed.version === "string" ? parsed.version : "unknown",
    };
  } catch {
    return null;
  }
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** 读 browsers.json 里 headless-shell 的 revision；读不到返回 null。 */
export function readRequiredRevision(playwrightCoreDir: string): string | null {
  const data = readJson<{ browsers?: Array<{ name?: string; revision?: string }> }>(
    path.join(playwrightCoreDir, "browsers.json"),
  );
  const descriptor = data?.browsers?.find((b) => b.name === BROWSER_NAME);
  return typeof descriptor?.revision === "string" ? descriptor.revision : null;
}

export function executableRelPathFor(
  revision: string,
  platform: string,
  arch: string,
): string | null {
  const rel = EXECUTABLE_PATHS[`${platform}-${arch}`];
  if (!rel) return null;
  return path.join(`chromium_headless_shell-${revision}`, ...rel);
}

function readManifest(dir: string): BrowserRuntimeManifest | null {
  const raw = readJson<Partial<BrowserRuntimeManifest>>(path.join(dir, MANIFEST_NAME));
  if (raw === null) return null;
  if (
    typeof raw.playwrightVersion !== "string" ||
    typeof raw.revision !== "string" ||
    typeof raw.platform !== "string" ||
    typeof raw.arch !== "string"
  ) {
    return null;
  }
  return {
    schemaVersion: typeof raw.schemaVersion === "number" ? raw.schemaVersion : 1,
    browser: typeof raw.browser === "string" ? raw.browser : BROWSER_NAME,
    playwrightVersion: raw.playwrightVersion,
    revision: raw.revision,
    platform: raw.platform,
    arch: raw.arch,
    executableRelPath: typeof raw.executableRelPath === "string" ? raw.executableRelPath : "",
    installedAt: typeof raw.installedAt === "string" ? raw.installedAt : "",
    source: typeof raw.source === "string" ? raw.source : "unknown",
  };
}

/**
 * 源码树候选：`services/` 往上四级是仓库根（src|dist/services → backend → packages → root）。
 * 也接受 `process.cwd()` 为仓库根的场景（测试从根启动）。
 */
function sourceCandidates(): string[] {
  return [
    path.resolve(HERE, "../../../../vendor/ms-playwright"),
    path.resolve(process.cwd(), "vendor/ms-playwright"),
  ];
}

/** 打包态候选：`resources/backend` → `resources/ms-playwright`。 */
function packagedCandidates(): string[] {
  return [
    path.resolve(HERE, "../ms-playwright"),
    path.resolve(HERE, "../../ms-playwright"),
  ];
}

function firstExistingDir(candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      // ignore
    }
  }
  return null;
}

function inspectDir(
  dir: string,
  kind: "bundled" | "override",
  playwrightVersion: string,
  revision: string,
  manifest: BrowserRuntimeManifest | null,
): PlaywrightRuntimeStatus {
  const rel = executableRelPathFor(revision, process.platform, process.arch);
  const exe = rel === null ? path.join(dir, "<unsupported-platform>") : path.join(dir, rel);

  if (!fs.existsSync(dir)) {
    return {
      kind: "missing",
      expectedDir: path.join(dir, `chromium_headless_shell-${revision}`),
      expectedExe: exe,
      detail: `目录不存在：${dir}`,
    };
  }

  // Manifest 的版本/revision 与当前包不一致：明确报 mismatch，不猜。
  if (manifest !== null && manifest.revision !== revision) {
    return {
      kind: "revision-mismatch",
      dir,
      expectedRevision: revision,
      foundRevision: manifest.revision,
    };
  }
  if (manifest !== null && manifest.playwrightVersion !== playwrightVersion) {
    return {
      kind: "revision-mismatch",
      dir,
      expectedRevision: revision,
      foundRevision: `${manifest.revision} (playwright ${manifest.playwrightVersion})`,
    };
  }

  try {
    if (fs.statSync(exe).isFile()) {
      return { kind, dir, manifest, executable: exe, revision };
    }
  } catch {
    // fall through
  }

  // 目录在但期望 revision 不在：把"实际有什么"报出来，便于定位"装错版本"。
  let found: string[] = [];
  try {
    found = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith("chromium_headless_shell-"))
      .map((e) => e.name.replace("chromium_headless_shell-", ""))
      .sort();
  } catch {
    // 读不了目录就按"缺 exe"处理，detail 里保留路径即可
  }
  if (found.length > 0 && !found.includes(revision)) {
    return {
      kind: "revision-mismatch",
      dir,
      expectedRevision: revision,
      foundRevision: found.join(", "),
    };
  }

  return {
    kind: "missing",
    expectedDir: path.join(dir, `chromium_headless_shell-${revision}`),
    expectedExe: exe,
    detail:
      found.length > 0
        ? `目录 ${dir} 中没有 revision ${revision}（现有：${found.join(", ")}）`
        : `目录 ${dir} 中没有任何 chromium_headless_shell-*`,
  };
}

/**
 * 解析当前应使用的浏览器运行时。**纯读取，不修改 process.env**。
 * 调用方通常只需要 `ensurePlaywrightRuntime()`。
 */
export function resolvePlaywrightRuntimeStatus(): PlaywrightRuntimeStatus {
  if (process.env.KW_PLAYWRIGHT_RUNTIME === "off") {
    return { kind: "user-cache", dir: null };
  }

  const playwrightPkg = resolvePackage("playwright");
  const playwrightCorePkg = resolvePackage("playwright-core");
  if (playwrightPkg === null || playwrightCorePkg === null) {
    return {
      kind: "playwright-missing",
      detail: "无法解析 playwright/playwright-core 的 package.json（依赖未安装？）",
    };
  }

  const revision = readRequiredRevision(playwrightCorePkg.dir);
  if (revision === null) {
    return {
      kind: "playwright-missing",
      detail: `playwright-core/browsers.json 中没有 ${BROWSER_NAME}`,
    };
  }

  const declared = process.env.KW_PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (declared !== undefined && declared.length > 0) {
    const dir = path.resolve(declared);
    const manifest = readManifest(dir);
    const status = inspectDir(dir, "override", playwrightPkg.version, revision, manifest);
    if (status.kind === "missing") {
      return {
        ...status,
        detail: `启动器声明了 KW_PLAYWRIGHT_BROWSERS_PATH=${declared}，但该目录不可用：${status.detail}`,
      };
    }
    return status;
  }

  const bundledDir = firstExistingDir([...sourceCandidates(), ...packagedCandidates()]);
  if (bundledDir !== null) {
    const manifest = readManifest(bundledDir);
    return inspectDir(bundledDir, "bundled", playwrightPkg.version, revision, manifest);
  }

  const standard = process.env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (standard !== undefined && standard.length > 0) {
    const dir = path.resolve(standard);
    return inspectDir(dir, "override", playwrightPkg.version, revision, readManifest(dir));
  }

  return { kind: "user-cache", dir: null };
}

/** 供 debug/诊断使用的稳定摘要（不抛异常）。 */
export function describePlaywrightRuntime(status: PlaywrightRuntimeStatus): Record<string, unknown> {
  switch (status.kind) {
    case "bundled":
    case "override":
      return {
        kind: status.kind,
        dir: status.dir,
        executable: status.executable,
        revision: status.revision,
        manifest: status.manifest,
      };
    case "user-cache":
      return { kind: "user-cache", dir: null };
    case "missing":
      return {
        kind: "missing",
        expectedDir: status.expectedDir,
        expectedExe: status.expectedExe,
        detail: status.detail,
      };
    case "revision-mismatch":
      return {
        kind: "revision-mismatch",
        dir: status.dir,
        expectedRevision: status.expectedRevision,
        foundRevision: status.foundRevision,
      };
    case "playwright-missing":
      return { kind: "playwright-missing", detail: status.detail };
  }
}

function logStatusOnce(status: PlaywrightRuntimeStatus): void {
  if (loggedOnce) return;
  loggedOnce = true;
  switch (status.kind) {
    case "bundled":
    case "override":
      logInfo("playwright-runtime: resolved", {
        source: status.kind,
        dir: status.dir,
        revision: status.revision,
        playwrightVersion: status.manifest?.playwrightVersion ?? "unknown",
      });
      break;
    case "user-cache":
      logWarn(
        "playwright-runtime: no project-local runtime found; falling back to Playwright user cache",
        { hint: "run `npm run setup:browser` to provision vendor/ms-playwright" },
      );
      break;
    case "missing":
      logWarn("playwright-runtime: declared runtime is missing", {
        expectedDir: status.expectedDir,
        expectedExe: status.expectedExe,
        detail: status.detail,
      });
      break;
    case "revision-mismatch":
      logWarn("playwright-runtime: revision mismatch", {
        dir: status.dir,
        expectedRevision: status.expectedRevision,
        foundRevision: status.foundRevision,
      });
      break;
    case "playwright-missing":
      logWarn("playwright-runtime: playwright package missing", { detail: status.detail });
      break;
  }
}

/**
 * 解析并**在首次调用时**把 `PLAYWRIGHT_BROWSERS_PATH` 固定到工程内路径。
 * 必须在第一次 `import("playwright")` 之前调用。
 *
 * - `KW_PLAYWRIGHT_BROWSERS_PATH` 声明了但无效：仍把 env 指过去（让 Playwright
 *   的报错路径与我们的提示一致），状态 `missing`，不回退用户缓存。
 * - 没有工程内目录：不设置 env，交给 Playwright 默认（仅开发兜底）。
 */
export function ensurePlaywrightRuntime(): PlaywrightRuntimeStatus {
  if (cachedStatus !== null) return cachedStatus;

  const status = resolvePlaywrightRuntimeStatus();
  switch (status.kind) {
    case "bundled":
    case "override":
      process.env.PLAYWRIGHT_BROWSERS_PATH = status.dir;
      break;
    case "missing":
      if (process.env.KW_PLAYWRIGHT_BROWSERS_PATH !== undefined) {
        process.env.PLAYWRIGHT_BROWSERS_PATH = path.resolve(
          process.env.KW_PLAYWRIGHT_BROWSERS_PATH,
        );
      }
      break;
    case "revision-mismatch":
      process.env.PLAYWRIGHT_BROWSERS_PATH = status.dir;
      break;
    case "user-cache":
    case "playwright-missing":
      break;
  }

  cachedStatus = status;
  logStatusOnce(status);
  return status;
}

export function getPlaywrightRuntimeStatus(): PlaywrightRuntimeStatus {
  return cachedStatus ?? ensurePlaywrightRuntime();
}

/** 仅供测试：清空单例与日志标记。 */
export function resetPlaywrightRuntimeForTests(): void {
  cachedStatus = null;
  loggedOnce = false;
}

/** 当前运行时是否"明确不可用"（用于 probe 的 fail-fast）。 */
export function isRuntimeUnavailable(
  status: PlaywrightRuntimeStatus,
): status is Extract<PlaywrightRuntimeStatus, { kind: "missing" | "revision-mismatch" | "playwright-missing" }> {
  return (
    status.kind === "missing" ||
    status.kind === "revision-mismatch" ||
    status.kind === "playwright-missing"
  );
}

export function runtimeErrorText(status: PlaywrightRuntimeStatus): string {
  switch (status.kind) {
    case "missing":
      return status.detail;
    case "revision-mismatch":
      return `期望 revision ${status.expectedRevision}，实际 ${status.foundRevision}（${status.dir}）`;
    case "playwright-missing":
      return status.detail;
    case "bundled":
    case "override":
      return `运行时可用：${status.executable}`;
    case "user-cache":
      return "未找到工程内运行时，使用 Playwright 默认用户缓存";
  }
}

export { errText as playwrightRuntimeErrorText };
