import path from "node:path";
import fse from "fs-extra";
import { NODE_ID_RE as NODE_ID_REGEX } from "../services/node-id-utils.js";

const USER_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const VIZ_ID_REGEX = /^[a-z][a-z0-9-]*$/;
const SESSION_ID_REGEX = /^s_\d{8}_\d{6}$/;
const TRACE_ID_REGEX = /^t_\d+_[a-z0-9]+$/;

// 敏感文件黑名单（v2.3，docs/profile/02-数据模型.md §8）：
// profile.json / learning-plan.json 是学习数据（非敏感凭据），所有权归 ProfileService 内部
// 白名单，不再列入黑名单（profile.json 已于 v2.3 移除）。
const FORBIDDEN_BASENAMES = ["config.json", ".env", "credentials.json"];

export interface PathGuardResult {
  safe: boolean;
  reason?: string;
}

/**
 * Validate that a file path is safe for access.
 * Prevents path traversal, sensitive file access, .git access,
 * and ensures the path stays within the user's data directory.
 */
export function validateSafePath(
  dataDir: string,
  userId: string,
  filePath: string,
  mode: "read" | "write" | "delete" = "read"
): PathGuardResult {
  // 1. userId format check
  if (!USER_ID_REGEX.test(userId) || userId.length === 0 || userId.length > 64) {
    return { safe: false, reason: `Invalid userId format: "${userId}"` };
  }

  // 2. No path traversal
  if (filePath.includes("..")) {
    return { safe: false, reason: "Path traversal detected: '..' not allowed" };
  }

  // 3. No .git access
  const segments = filePath.split(/[/\\]/);
  if (segments.includes(".git")) {
    return { safe: false, reason: ".git directory access is forbidden" };
  }

  // 4. No forbidden basenames (all modes)
  const basename = path.basename(filePath);
  if (basename === "config.json" || basename === ".env" || basename === "credentials.json") {
    return { safe: false, reason: `Access to "${basename}" is forbidden` };
  }

  // 5. _ prefix path write restriction (for tools)
  if (mode === "write" || mode === "delete") {
    // Check if path targets a _ prefix file/folder under nodes/
    const nodesIdx = segments.indexOf("nodes");
    if (nodesIdx !== -1 && segments.length > nodesIdx + 1) {
      const afterNodes = segments[nodesIdx + 1];
      if (afterNodes.startsWith("_")) {
        return { safe: false, reason: `Tool write access to "_"-prefixed path is forbidden: "${afterNodes}"` };
      }
    }
  }

  // 6. Realpath boundary check
  const userDir = path.resolve(dataDir, userId);
  const resolvedPath = path.resolve(userDir, filePath);
  if (!resolvedPath.startsWith(userDir + path.sep) && resolvedPath !== userDir) {
    return { safe: false, reason: "Path escapes user data directory" };
  }

  return { safe: true };
}

/**
 * Validate userId format
 */
export function isValidUserId(userId: string): boolean {
  return USER_ID_REGEX.test(userId) && userId.length > 0 && userId.length <= 64;
}

/**
 * Validate nodeId format: lowercase letters and hyphens, no _ prefix
 */
export function isValidNodeId(nodeId: string): boolean {
  return NODE_ID_REGEX.test(nodeId);
}

/**
 * Validate viz_id format: lowercase letters, digits, hyphens; must start with letter
 */
export function isValidVizId(vizId: string): boolean {
  return VIZ_ID_REGEX.test(vizId);
}

/**
 * Validate sessionId format
 */
export function isValidSessionId(sessionId: string): boolean {
  return SESSION_ID_REGEX.test(sessionId);
}

/**
 * Validate HTML filename parameter for search_html / read_html_range / edit_html tools.
 *
 * Prevents path traversal: no "..", no absolute paths, no leading "/".
 * Allowed patterns:
 *   - "math-fraction.html"             (primary HTML file)
 *   - "viz/refraction-demo.html"       (viz sub-directory HTML)
 *   - "math-fraction-intro.html"       (secondary HTML)
 *
 * Disallowed:
 *   - "../../etc/passwd"               (path traversal)
 *   - "/etc/passwd"                    (absolute path)
 *   - "viz/../config.json"            (traversal inside path)
 *   - "C:\\Windows\\system32"          (Windows absolute)
 */
export function isValidHtmlFilename(filename: string): boolean {
  // No absolute paths (Unix or Windows)
  if (filename.startsWith("/") || /^[A-Za-z]:/.test(filename)) return false;
  // No path traversal
  if (filename.includes("..")) return false;
  // Must be a reasonable HTML filename (letters, digits, hyphens, underscores, dots, single sub-dir)
  return /^[a-zA-Z0-9_][a-zA-Z0-9_.\-/]*\.html$/.test(filename) &&
    // Only allow single-level sub-directory (e.g. viz/xxx.html), no deeper nesting
    (filename.match(/\//g) || []).length <= 1;
}

/**
 * Normalize an LLM-provided html_filename into a safe, single `.html` basename.
 *
 * Why this exists: tools.ts used to do `(html_filename || node_id) + ".html"`.
 * When the LLM passed a name already ending in `.html` (e.g. "x.html"), the naive
 * concatenation produced "x.html.html". That double-suffix name was written to disk,
 * recorded in node.json `html_files`, returned to the frontend as `html_file`, and
 * finally rejected by pages.ts `ROOT_FILE_NAME_REGEX` (no second `.` allowed) →
 * HTTP 400 `{"error":"Invalid fileName format"}` → node unopenable. This happened
 * intermittently because it depended on whether the LLM added the suffix that turn.
 *
 * Guarantees:
 *  - Strips path separators (`/`, `\`) so the result is a flat basename (no traversal).
 *  - Strips any existing `.html` / `.htm` suffix (case-insensitive, repeated) before
 *    re-adding a single `.html`.
 *  - Keeps only `[a-zA-Z0-9_-]`; other chars (spaces, CJK, dots beyond the suffix)
 *    become `-`.
 *  - Falls back to `nodeId` when `raw` is empty / undefined / all-illegal.
 *  - Result always matches `/^[a-zA-Z0-9_-]+\.html$/` (passes isValidHtmlFilename
 *    for the single-file case).
 *
 * @param raw    LLM-provided html_filename (may be undefined / empty / suffixed)
 * @param nodeId Fallback base name when raw is unusable
 */
export function normalizeHtmlFileName(raw: string | undefined, nodeId: string): string {
  // Strip any path separators first → flat basename, kills traversal like "../x".
  const noPath = (raw ?? "").replace(/[/\\]+/g, "-");

  // Repeatedly strip a trailing .html / .htm (case-insensitive) so "x.html.html"
  // and "x.HTML" both collapse to "x".
  let base = noPath.trim();
  while (/\.html?$/i.test(base)) {
    base = base.replace(/\.html?$/i, "");
  }

  // Keep only filename-safe chars; collapse everything else to "-".
  const sanitized = base.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");

  // Fallback to nodeId when nothing usable remains. nodeId itself is validated
  // upstream (isValidNodeId), so it is a safe base.
  const finalBase = sanitized.length > 0 ? sanitized : nodeId;
  return `${finalBase}.html`;
}

/**
 * Validate traceId format
 */
export function isValidTraceId(traceId: string): boolean {
  return TRACE_ID_REGEX.test(traceId);
}

/**
 * Mask an API key, showing only the last 4 characters
 */
export function maskApiKey(key: string): string {
  if (!key || key.length <= 4) return "****";
  return "****" + key.slice(-4);
}


/**
 * Cycle detection for move_node: check if newParentId is a descendant of nodeId
 */
export function wouldCreateCycle(
  nodeId: string,
  newParentId: string,
  nodes: Record<string, { parent?: string }>
): boolean {
  let current: string | undefined = newParentId;
  const visited = new Set<string>();
  while (current) {
    if (current === nodeId) return true;
    if (visited.has(current)) return true; // existing cycle in data
    visited.add(current);
    current = nodes[current]?.parent;
  }
  return false;
}
