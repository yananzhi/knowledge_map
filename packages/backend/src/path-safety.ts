import path from "node:path";

/**
 * 跨平台「绝对路径」判定。
 *
 * Node 的 `path.isAbsolute` 是**平台相关**的：`C:/x.html`、`C:\x.html`、`\\server\share\x.html`
 * 只有 Windows 上才算绝对路径，macOS / Linux 上会被当成普通相对名放行。本工程的用户数据会在
 * 不同 OS 间流转（导出 / 导入、多机同步），路径护栏的语义必须与平台无关，否则会出现
 * 「在一台机器上被拦下的路径，换台机器就能写出去」（反之亦然）。
 *
 * 平台相关分支集中在这里：业务侧判用户输入的路径时**不要**直接调 `path.isAbsolute`。
 */
export function isAbsoluteAnyPlatform(candidate: string): boolean {
  return path.posix.isAbsolute(candidate) || path.win32.isAbsolute(candidate);
}
