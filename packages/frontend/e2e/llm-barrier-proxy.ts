/**
 * Test-only transparent LLM proxy that can hold the first N real model
 * requests (those carrying tools) at a barrier, then forward the exact request
 * to the configured upstream and stream its response back unchanged.
 *
 * The user config points only the active LLM base_url at this proxy so tests
 * can prove both the model request arrived and that unrelated UI writes finish
 * while the model stream is paused. Model calls and responses are real.
 */
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";

export interface LlmBarrierProxy {
  readonly proxyBaseUrl: string;
  readonly upstreamBaseUrl: string;
  waitForToolRequests(count: number, timeoutMs?: number): Promise<void>;
  release(): void;
  close(): Promise<void>;
}

export function backendDataDir(): string {
  return path.resolve(process.cwd(), "../backend/data");
}

export function userConfigPaths(userId: string): { legacy: string; v1: string } {
  const root = backendDataDir();
  return {
    legacy: path.join(root, userId, "config.json"),
    v1: path.join(root, "_knowledge-maps", userId, "settings", "config.json"),
  };
}

/** Read the active LLM base_url from either the legacy or V1 config copy. */
export function readUserActiveBaseUrl(userId: string): string {
  const paths = userConfigPaths(userId);
  for (const file of [paths.legacy, paths.v1]) {
    if (!fs.existsSync(file)) continue;
    const config = JSON.parse(fs.readFileSync(file, "utf-8")) as {
      active_llm?: string;
      llms?: Record<string, { base_url?: string }>;
    };
    const entry = config.active_llm && config.llms ? config.llms[config.active_llm] : undefined;
    if (entry && typeof entry.base_url === "string") return entry.base_url;
  }
  throw new Error(`no active llm base_url found for user ${userId}`);
}

/** Read the active LLM's original base_url and rewrite both config copies to the proxy. */
export function pointUserLlmAtProxy(userId: string, proxyBaseUrl: string): { upstreamBaseUrl: string } {
  const paths = userConfigPaths(userId);
  let upstreamBaseUrl: string | null = null;
  for (const file of [paths.legacy, paths.v1]) {
    if (!fs.existsSync(file)) continue;
    const config = JSON.parse(fs.readFileSync(file, "utf-8")) as {
      active_llm?: string;
      llms?: Record<string, { base_url?: string }>;
    };
    const active = config.active_llm;
    const entry = active && config.llms ? config.llms[active] : undefined;
    if (!entry || typeof entry.base_url !== "string") {
      throw new Error(`user config ${file} has no active llm base_url`);
    }
    upstreamBaseUrl ??= entry.base_url;
    entry.base_url = proxyBaseUrl;
    fs.writeFileSync(file, JSON.stringify(config, null, 2), "utf-8");
  }
  if (!upstreamBaseUrl) throw new Error(`no config found for user ${userId}`);
  return { upstreamBaseUrl };
}

export async function startLlmBarrierProxy(
  upstreamBaseUrl: string,
  options: { holdToolRequests: number; label?: string },
): Promise<LlmBarrierProxy> {
  let held = 0;
  let released = false;
  let releaseResolve: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  const waiters: Array<{ count: number; resolve: () => void }> = [];

  const notify = (): void => {
    for (const waiter of [...waiters]) {
      if (held >= waiter.count) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        const body = Buffer.concat(chunks);
        let isToolRequest = false;
        try {
          const parsed = JSON.parse(body.toString("utf-8")) as { tools?: unknown };
          isToolRequest = Array.isArray(parsed.tools) && parsed.tools.length > 0;
        } catch {
          // Non-JSON body: forward immediately.
        }
        let clientClosed = false;
        res.on("close", () => {
          if (!res.writableEnded) clientClosed = true;
        });
        if (isToolRequest && held < options.holdToolRequests) {
          held++;
          notify();
          await gate;
        }
        if (clientClosed) {
          res.destroy();
          return;
        }
        const upstreamPath = req.url?.startsWith("/proxy")
          ? req.url.slice("/proxy".length) || "/"
          : req.url || "/";
        const target = new URL(upstreamBaseUrl.replace(/\/$/, "") + upstreamPath);
        const headers: Record<string, string | string[] | undefined> = { ...req.headers };
        delete headers.host;
        delete headers["content-length"];
        delete headers.connection;
        delete headers["transfer-encoding"];
        headers["content-length"] = String(body.length);
        const requestModule = target.protocol === "https:" ? https : http;
        const upReq = requestModule.request(
          target,
          { method: req.method, headers },
          (upRes) => {
            if (clientClosed) {
              upRes.resume();
              return;
            }
            res.writeHead(upRes.statusCode ?? 502, upRes.headers);
            upRes.pipe(res);
            upRes.on("error", () => {
              if (!res.writableEnded) res.destroy();
            });
          },
        );
        upReq.on("error", (err) => {
          if (!res.headersSent) {
            res.writeHead(502, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: `llm barrier proxy upstream error: ${err.message}` } }));
          } else if (!res.writableEnded) {
            res.destroy();
          }
        });
        upReq.end(body);
      })().catch((err: unknown) => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }));
        } else if (!res.writableEnded) {
          res.destroy();
        }
      });
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("llm barrier proxy failed to bind");
  const proxyBaseUrl = `http://127.0.0.1:${address.port}/proxy`;
  return {
    proxyBaseUrl,
    upstreamBaseUrl,
    waitForToolRequests(count: number, timeoutMs = 60_000): Promise<void> {
      if (held >= count) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === onMatch);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`LLM barrier: expected ${count} tool request(s), got ${held} after ${timeoutMs}ms`));
        }, timeoutMs);
        const onMatch = (): void => {
          clearTimeout(timer);
          resolve();
        };
        waiters.push({ count, resolve: onMatch });
      });
    },
    release(): void {
      if (released) return;
      released = true;
      releaseResolve?.();
    },
    async close(): Promise<void> {
      if (!released) {
        released = true;
        releaseResolve?.();
      }
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
