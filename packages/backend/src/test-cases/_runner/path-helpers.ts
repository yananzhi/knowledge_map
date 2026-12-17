/**
 * Cross-platform __dirname / __filename replacement.
 *
 * On Windows, `new URL(import.meta.url).pathname` returns `/D:/...` (with a
 * leading slash), which breaks `path.dirname()`. `fileURLToPath()` handles
 * this correctly on all platforms.
 *
 * Usage:
 *   import { getDirname } from "../_runner/path-helpers.js";
 *   const __dirname = getDirname(import.meta.url);
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

export function getDirname(metaUrl: string): string {
  return path.dirname(fileURLToPath(metaUrl));
}

export function getFilename(metaUrl: string): string {
  return fileURLToPath(metaUrl);
}
