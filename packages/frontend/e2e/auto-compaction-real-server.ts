import os from "node:os";
import path from "node:path";
import fse from "fs-extra";

// This runner must be launched in a separate process: route modules capture env at import time.
const dataDir = process.env.KW_AUTO_COMPACT_DATA_DIR;
if (!dataDir || !path.isAbsolute(dataDir) || !path.resolve(dataDir).startsWith(path.resolve(os.tmpdir()) + path.sep)) {
  throw new Error("Automatic Compact UI fixture requires a fresh absolute directory under the system temp root");
}
if (await fse.pathExists(dataDir)) throw new Error("Refusing to reuse an existing automatic Compact fixture directory");
await fse.ensureDir(dataDir);
process.env.DATA_DIR = dataDir;
process.env.AUTH_USERNAME = "auto-compact-fixture";
process.env.AUTH_PASSWORD = "isolated-fixture-login";
process.env.CODEBUDDY_SAFE_DELETE_ENABLED = "0";
process.env.LLM_FETCH_DUMP_DIR = "";

const { seedAutoCompactSettings, seedAutoCompactHistory, AUTO_COMPACT_USER } = await import("../../backend/src/test-cases/session-auto-compact-real/fixture.js");
const { MapService } = await import("../../backend/src/services/map-service.js");
await new MapService(dataDir).initUser(AUTO_COMPACT_USER, [{ id: "math-orchid", label: "验收目标" }]);
await seedAutoCompactSettings(dataDir);
const session = await seedAutoCompactHistory(dataDir);
await fse.writeJson(path.join(dataDir, "fixture.json"), { userId: AUTO_COMPACT_USER, sessionId: session.id });
const { createApp } = await import("../../backend/src/app.js");
const app = await createApp({ dataDir });
await app.listen({ port: Number(process.env.BACKEND_PORT ?? 3338), host: "127.0.0.1" });
const shutdown = async (): Promise<void> => { await app.close(); process.exit(0); };
process.on("SIGTERM", () => { void shutdown(); });
process.on("SIGINT", () => { void shutdown(); });
