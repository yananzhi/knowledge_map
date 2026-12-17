const http = require("http");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const PORT = parseInt(process.env.FRONTEND_PORT || "5173", 10);
const BACKEND_PORT = parseInt(process.env.BACKEND_PORT || "3001", 10);
const DIST_DIR = path.resolve(__dirname, "../packages/frontend/dist");

const MIME_TYPES = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".mjs": "application/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".eot": "application/vnd.ms-fontobject",
};

const COMPRESSIBLE = new Set([
  "text/html",
  "application/javascript",
  "text/css",
  "application/json",
  "image/svg+xml",
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getMimeType(filePath) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream";
}

function acceptsEncoding(req, encoding) {
  return (req.headers["accept-encoding"] || "").includes(encoding);
}

// ---------------------------------------------------------------------------
// Static file serving with gzip / deflate
// ---------------------------------------------------------------------------

function serveStatic(req, res) {
  // Strip query string for file-path lookup
  let filePath = path.join(
    DIST_DIR,
    req.url === "/" ? "index.html" : req.url.split("?")[0]
  );

  // SPA fallback — unknown paths serve index.html so client-side routing works
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(DIST_DIR, "index.html");
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
      return;
    }

    const mimeType = getMimeType(filePath);
    const isHtml = path.basename(filePath) === "index.html";
    const headers = {
      "Content-Type": mimeType,
      "Cache-Control": isHtml
        ? "no-cache"
        : "public, max-age=31536000, immutable",
    };

    if (COMPRESSIBLE.has(mimeType) && acceptsEncoding(req, "gzip")) {
      zlib.gzip(data, (gzErr, gzData) => {
        if (gzErr) {
          res.writeHead(200, headers);
          res.end(data);
          return;
        }
        res.writeHead(200, { ...headers, "Content-Encoding": "gzip" });
        res.end(gzData);
      });
    } else if (
      COMPRESSIBLE.has(mimeType) &&
      acceptsEncoding(req, "deflate")
    ) {
      zlib.deflate(data, (dErr, dData) => {
        if (dErr) {
          res.writeHead(200, headers);
          res.end(data);
          return;
        }
        res.writeHead(200, { ...headers, "Content-Encoding": "deflate" });
        res.end(dData);
      });
    } else {
      res.writeHead(200, headers);
      res.end(data);
    }
  });
}

// ---------------------------------------------------------------------------
// Reverse proxy /api/* → backend
// ---------------------------------------------------------------------------

function proxyApi(req, res) {
  const options = {
    hostname: "127.0.0.1",
    port: BACKEND_PORT,
    path: req.url,
    method: req.method,
    headers: { ...req.headers, host: `127.0.0.1:${BACKEND_PORT}` },
  };

  const proxy = http.request(options, (backendRes) => {
    res.writeHead(backendRes.statusCode, backendRes.headers);
    backendRes.pipe(res, { end: true });
  });

  proxy.on("error", (err) => {
    console.error("[proxy] error:", err.message);
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Backend unavailable" }));
    }
  });

  req.pipe(proxy, { end: true });
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
  if (req.url.startsWith("/api/")) {
    proxyApi(req, res);
  } else {
    serveStatic(req, res);
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[frontend] Production server on http://0.0.0.0:${PORT}`);
  console.log(`[frontend] Proxying /api/* → http://127.0.0.1:${BACKEND_PORT}`);
  console.log(`[frontend] Static files from: ${DIST_DIR}`);
  console.log("[frontend] Gzip compression enabled");
});
