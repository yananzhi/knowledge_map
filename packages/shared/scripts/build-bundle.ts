/**
 * esbuild minify script for shared package — produces minified JS from tsc output.
 *
 * Output: dist/*.js (minified, no source map, no comments)
 *         Overwrites the tsc-compiled JS files with minified versions.
 *
 * Usage:  npm run build:bundle
 *
 * Flow: tsc (compile TS -> JS) -> esbuild (minify JS in-place)
 *
 * Note: Zod schema definitions still show .enum(), .object() etc. after minify,
 * but field names (api_key, max_tokens) and comments are removed. For a pure
 * schema package, field names cannot be obfuscated (they are API contracts),
 * so minify mainly removes comments and whitespace.
 */

import esbuild from "esbuild";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const OUTDIR = path.join(projectRoot, "dist");

// Minify every JS file from tsc output (esbuild reads from dist/, writes back to dist/).
// 曾经的硬编码清单漏掉后加的 latex.js / schemas/{ask-user,learning-plan,node-id,profile,task-batch}.js，
// 导致这些文件从不 minify -> check-obfuscation 失败（打包红）。改为动态发现全部 .js，
// 新增 schema 自动覆盖，杜绝再次漏项。`.d.ts` 不是 .js，天然不入选。
const allJs = (await fse.readdir(OUTDIR, { recursive: true }))
  .map((f) => String(f))
  .filter((f) => f.endsWith(".js"));
if (allJs.length === 0) {
  throw new Error(`[build-bundle] 未在 ${OUTDIR} 找到任何 .js（tsc 是否已跑？）`);
}
const entryPoints = allJs.map((f) => path.join(OUTDIR, f));

await esbuild.build({
  entryPoints,
  bundle: false, // Don't bundle — each file stays independent
  platform: "neutral",
  format: "esm",
  outdir: OUTDIR,
  allowOverwrite: true, // Overwrite tsc-compiled JS with minified versions
  minify: true, // Remove comments and whitespace, shorten local identifiers
  sourcemap: false, // No source map
  legalComments: "none", // Remove legal comments
});

// Clean up tsc artifacts that are not needed in production:
// .map files and .tsbuildinfo files.
// NOTE: We keep .d.ts files because backend's tsc depends on them for type checking.
// The electron-builder.yml already filters out .d.ts from the packaged output.
const distFiles = await fse.readdir(OUTDIR, { recursive: true });
let cleaned = 0;
for (const file of distFiles) {
  const filePath = path.join(OUTDIR, String(file));
  const stat = await fse.stat(filePath);
  if (stat.isFile() && /\.(map|tsbuildinfo)$/.test(filePath)) {
    await fse.remove(filePath);
    cleaned++;
  }
}

console.log(`[build-bundle] Shared schemas minified -> dist/`);
if (cleaned > 0) console.log(`[build-bundle] Cleaned ${cleaned} tsc artifact(s) (.map, .tsbuildinfo)`);
