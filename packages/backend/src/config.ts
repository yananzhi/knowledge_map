import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { guardConfig } from "./agents/guard-config.js";

// Resolve .env from monorepo root
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const monorepoRoot = path.resolve(__dirname, "../../..");
dotenv.config({ path: path.join(monorepoRoot, ".env") });

export const DEFAULT_TIMEOUT_SECONDS = guardConfig.agentFlow.defaultTimeoutSeconds;

export const config = {
  port: parseInt(process.env.BACKEND_PORT || "3001", 10),
  host: process.env.BACKEND_HOST || "0.0.0.0",
  dataDir: process.env.DATA_DIR || "./data",
  enableReplayApi: process.env.ENABLE_REPLAY_API === "true",
  enableDebugCommits: process.env.ENABLE_DEBUG_COMMITS === "true",
  mcpToken: process.env.KW_MCP_TOKEN || "",
  auth: {
    username: process.env.AUTH_USERNAME || "",
    password: process.env.AUTH_PASSWORD || "",
  },
};
