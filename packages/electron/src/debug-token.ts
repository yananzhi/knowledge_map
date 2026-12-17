/**
 * 桌面端默认 DEBUG_TOKEN。
 *
 * 背景：DEBUG_TOKEN 原本只从根 `.env` 读（`process.env.DEBUG_TOKEN`），打包版的
 * 主进程在 `resources/app.asar` 里跑，读不到仓库根 `.env` ⇒ 打包后 `/api/debug/*`
 * 全部 403，侧边栏 Debug 入口只会弹「DEBUG_TOKEN 未配置」。这里让打包版开箱可用：
 *
 *   1. 显式环境变量（`.env` / packaged-e2e 注入 / 用户自定义）优先；
 *   2. 否则读 userData 下持久化的 `debug-token.txt`（重启后同一 token，调试 URL 不失效）；
 *   3. 都没有就生成 32 位随机 token 并落盘。
 *
 * 落盘失败（只读目录、权限问题）不阻断启动：返回内存 token，本次运行仍可开 Debug 页。
 * 注：桌面模式后端不启用 cookie 鉴权（`isAuthConfigured()` 为 false），
 * `/api/debug-token` 本身不设防；随机 token 只是避免"每个安装包共用同一个常量"。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** 持久化文件名（放在 Electron userData 根目录）。 */
export const DEBUG_TOKEN_FILENAME = "debug-token.txt";

export type DebugTokenSource = "env" | "file" | "generated";

export interface DebugTokenResult {
  token: string;
  source: DebugTokenSource;
}

export interface ResolveDebugTokenOptions {
  /** Electron `app.getPath("userData")` */
  userDataDir: string;
  /** 显式配置的 token（传 `process.env.DEBUG_TOKEN`）；空串/纯空白视为未配置 */
  envToken?: string | null;
  /** 测试注入点：替换随机生成 */
  generate?: () => string;
}

/** userData 下的 token 文件绝对路径。 */
export function debugTokenFilePath(userDataDir: string): string {
  return path.join(userDataDir, DEBUG_TOKEN_FILENAME);
}

/** 32 位十六进制随机 token（128 bit 熵）。 */
export function generateDebugToken(): string {
  return crypto.randomBytes(16).toString("hex");
}

/**
 * 解析本次运行使用的 DEBUG_TOKEN（见文件头注释的优先级）。
 * 不修改 `process.env`，由调用方决定是否注入给后端子进程。
 */
export function resolveDebugToken(options: ResolveDebugTokenOptions): DebugTokenResult {
  const envToken = options.envToken?.trim();
  if (envToken) return { token: envToken, source: "env" };

  const tokenPath = debugTokenFilePath(options.userDataDir);
  const persisted = readPersistedToken(tokenPath);
  if (persisted) return { token: persisted, source: "file" };

  const token = (options.generate ?? generateDebugToken)();
  try {
    fs.mkdirSync(options.userDataDir, { recursive: true });
    // mode 在 Windows 上被忽略，POSIX 下限制为当前用户可读写。
    fs.writeFileSync(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (err) {
    console.warn(
      "[debug-token] failed to persist debug token (in-memory token used for this run):",
      err instanceof Error ? err.message : String(err),
    );
  }
  return { token, source: "generated" };
}

/** 读已落盘的 token；文件不存在（ENOENT）属正常情况，其余错误留痕。 */
function readPersistedToken(tokenPath: string): string | null {
  try {
    const raw = fs.readFileSync(tokenPath, "utf8").trim();
    return raw.length > 0 ? raw : null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      console.warn(
        "[debug-token] failed to read persisted debug token:",
        err instanceof Error ? err.message : String(err),
      );
    }
    return null;
  }
}
