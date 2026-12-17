// Structured logger utility that produces JSON logs compatible with Fastify's format.
// Use this in non-route code (services, agents) where request.log is not available.

// ---------------------------------------------------------------------------
// Redaction utilities
// ---------------------------------------------------------------------------

/** Redact an API key: show first 4 chars + "***" + last 4 chars.
 *  Short keys (<=8 chars) are fully masked to avoid leaking the entire key. */
export function redactApiKey(key: string): string {
  if (!key) return "***";
  if (key.length <= 8) return "***";
  return key.slice(0, 4) + "***" + key.slice(-4);
}

/** Redact an absolute path by replacing the dataDir prefix with `<data>`.
 *  If the path does not start with dataDir, returns the path unchanged. */
export function redactPath(absolutePath: string, dataDir: string): string {
  if (!absolutePath || !dataDir) return absolutePath;
  // Normalize separators to forward slashes for consistent comparison
  const normPath = absolutePath.replace(/\\/g, "/");
  const normDataDir = dataDir.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normPath.startsWith(normDataDir + "/")) {
    return "<data>" + normPath.slice(normDataDir.length);
  }
  if (normPath === normDataDir) {
    return "<data>";
  }
  return absolutePath;
}

/** Check whether DEBUG_LLM mode is enabled via environment variable. */
export function isDebugLLM(): boolean {
  return process.env.DEBUG_LLM === "true";
}

// ---------------------------------------------------------------------------
// Structured logging helpers
// ---------------------------------------------------------------------------

function formatLog(level: string, msg: string, ctx?: Record<string, unknown>): string {
  return JSON.stringify({
    level: level === "warn" ? 40 : level === "error" ? 50 : 30,
    time: Date.now(),
    msg,
    ...ctx,
  });
}

export function logInfo(msg: string, ctx?: Record<string, unknown>): void {
  console.log(formatLog("info", msg, ctx));
}

export function logWarn(msg: string, ctx?: Record<string, unknown>): void {
  console.warn(formatLog("warn", msg, ctx));
}

export function logError(msg: string, ctx?: Record<string, unknown>): void {
  console.error(formatLog("error", msg, ctx));
}
