import { getDefaultBaseUrl } from "../services/api/index.js";
import { isDesktopMode } from "../services/config.js";

/**
 * 用系统浏览器打开「网页版」。
 *
 * 背景：整个应用有两种访问形态——Electron 桌面端，以及后端 Fastify 顺带
 * 托管前端 dist 后开出的网页版（`http://localhost:<port>`，同端口也支持局域网
 * 访问）。桌面端用 file:// 加载前端，用户看不到网页版的地址，所以侧边栏放一个
 * 入口：探测后端真实端口 → `window.open` 交给系统浏览器。
 *
 * 为什么 window.open 就够：Electron 主进程的 `setWindowOpenHandler` 对 http(s)
 * 一律 `shell.openExternal` 并用 `action: "deny"` 拒绝创建新 BrowserWindow，
 * 于是桌面端点下去就是系统默认浏览器；网页端则是普通新标签页。
 *
 * 端口自动探测：
 *   1. 优先取 transport 基址里的端口（桌面端 index.tsx 启动时设过 baseUrl）；
 *   2. 再按 3001~3010 兜底扫描——用户改过 `backend-config.json` 时端口会漂移；
 *   3. 以 `/api/health` 的 200 作为「这就是本应用的端口」的判据。
 */

/** 后端默认端口，与 electron/backend-path-resolver.ts 的 DEFAULT_PORT 保持一致。 */
const DEFAULT_PORT = 3001;
/** 兜底扫描数量：DEFAULT_PORT .. DEFAULT_PORT + 9。 */
const PORT_SCAN_COUNT = 10;
/** 单端口健康探测超时。 */
const PROBE_TIMEOUT_MS = 800;
/** 健康检查路径（server 侧无条件返回 { status: "ok" }）。 */
const HEALTH_PATH = "/api/health";

export type OpenInBrowserResult = "opened" | "failed";

/** 仅依赖 `ok` 的最小 fetch 形状，便于测试注入。 */
export type ProbeFetch = (
  url: string,
  init: { signal: AbortSignal },
) => Promise<{ ok: boolean }>;

export interface DetectPortOptions {
  fetchFn?: ProbeFetch;
  timeoutMs?: number;
  ports?: readonly number[];
}

export interface OpenInBrowserOptions {
  fetchFn?: ProbeFetch;
  timeoutMs?: number;
  /** 打开方式注入点（测试用），默认 window.open 新标签。 */
  openWindow?: (url: string) => void;
}

/** 从 baseUrl 中取端口；无端口（相对基址 / 空串）时返回 null。 */
function parsePort(baseUrl: string): number | null {
  if (!baseUrl) return null;
  try {
    const { port } = new URL(baseUrl);
    if (!port) return null;
    const parsed = Number(port);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 候选端口列表：基址端口优先，其后补 3001~3010（去重）。
 */
export function candidatePorts(baseUrl: string = getDefaultBaseUrl()): number[] {
  const ports: number[] = [];
  const preferred = parsePort(baseUrl);
  if (preferred !== null) ports.push(preferred);
  for (let i = 0; i < PORT_SCAN_COUNT; i++) {
    const port = DEFAULT_PORT + i;
    if (!ports.includes(port)) ports.push(port);
  }
  return ports;
}

export function localhostUrl(port: number): string {
  return `http://localhost:${port}`;
}

async function isHealthy(
  port: number,
  fetchFn: ProbeFetch,
  timeoutMs: number,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${localhostUrl(port)}${HEALTH_PATH}`, {
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 探测正在监听的后端端口，全部失败返回 null。
 *
 * 并行探测：目标都是本机回环，串行等 10 个超时最坏 8s，按钮看起来像没反应。
 */
export async function detectBackendPort(
  options: DetectPortOptions = {},
): Promise<number | null> {
  const {
    fetchFn = (url, init) => fetch(url, init),
    timeoutMs = PROBE_TIMEOUT_MS,
    ports = candidatePorts(),
  } = options;

  const results = await Promise.all(
    ports.map(async (port) => ({ port, ok: await isHealthy(port, fetchFn, timeoutMs) })),
  );
  const hit = results.find((r) => r.ok);
  return hit ? hit.port : null;
}

/**
 * 打开网页版。返回 "failed" 仅表示「桌面端且一个端口都没探到」，
 * 由调用方提示用户（后端未起来时前端其实也用不了，属于异常态）。
 */
export async function openAppInBrowser(
  options: OpenInBrowserOptions = {},
): Promise<OpenInBrowserResult> {
  const {
    fetchFn = (url, init) => fetch(url, init),
    timeoutMs = PROBE_TIMEOUT_MS,
    openWindow,
  } = options;

  const open =
    openWindow ??
    ((url: string) => {
      window.open(url, "_blank", "noopener");
    });

  // 网页端（server 模式）本来就在浏览器里：当前地址即目标，不需要探测端口，
  // 也避免把局域网访问的地址硬改成 localhost（客户端访问 localhost 会打到自己机器）。
  if (!isDesktopMode()) {
    open(window.location.href);
    return "opened";
  }

  const port = await detectBackendPort({ fetchFn, timeoutMs });
  if (port === null) return "failed";

  open(localhostUrl(port));
  return "opened";
}
