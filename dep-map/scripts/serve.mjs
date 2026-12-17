#!/usr/bin/env node
/**
 * serve.mjs — 本地预览「前置依赖地图分析」。
 *
 * 用法：
 *   node dep-map/scripts/serve.mjs            # http://127.0.0.1:4173
 *   node dep-map/scripts/serve.mjs --port 8080
 *   node dep-map/scripts/serve.mjs --dir dep-map/data
 *
 * 发布时不需要它：dist/ 是纯静态目录，任何静态托管都能跑。
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);

function argValue(flag, fallback) {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}

const port = Number(argValue("--port", "4173"));
const root = path.resolve(argValue("--dir", path.join(__dirname, "../dist")));

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

if (!fs.existsSync(root)) {
  console.error(`目录不存在：${root}\n先运行 node dep-map/scripts/build.mjs`);
  process.exit(1);
}

const server = http.createServer((req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url || "/", "http://localhost").pathname);
  } catch {
    res.writeHead(400).end("Bad Request");
    return;
  }
  if (urlPath.endsWith("/")) urlPath += "index.html";
  const filePath = path.resolve(root, "." + urlPath);
  if (!filePath.startsWith(root)) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      // 单页回退
      fs.readFile(path.join(root, "index.html"), (err2, html) => {
        if (err2) {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not Found");
          return;
        }
        res.writeHead(200, { "content-type": MIME[".html"] }).end(html);
      });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "content-type": MIME[ext] || "application/octet-stream",
      "cache-control": "no-store",
    }).end(data);
  });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`前置依赖地图分析： http://127.0.0.1:${port}`);
  console.log(`目录：${root}`);
  console.log("Ctrl+C 停止");
});
