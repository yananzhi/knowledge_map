/**
 * 一次性：给 e2e 真后端预置用户（地图 + 真实 LLM 配置）。
 * 用法：node --import tsx scripts/e2e-seed-skill-user.ts <userId>
 * 读取 packages/backend/src/test-cases/test-config.json 的 real_llm 写入磁盘 active 配置。
 */
import { MapService } from "../packages/backend/src/services/map-service.js";
import { ConfigService } from "../packages/backend/src/services/config-service.js";
import { loadTestConfig } from "../packages/backend/src/test-cases/_runner/test-config.js";
import path from "node:path";
import fse from "fs-extra";
import { fileURLToPath } from "node:url";

const userId = process.argv[2];
if (!userId) throw new Error("用法：... <userId>");
const dataDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "packages", "backend", "data");

// 每次重建，保证 e2e 从干净会话起跑（旧会话历史会污染断言）
await fse.remove(path.join(dataDir, userId));

const mapService = new MapService(dataDir);
await mapService.initUser(userId, [{ id: "math", label: "数学" }]);

const testConfig = await loadTestConfig();
const real = (testConfig as unknown as { real_llm: Record<string, unknown> }).real_llm;
if (!real) throw new Error("test-config.json 缺 real_llm");
const configService = new ConfigService(dataDir);
await configService.addLLMConfig(userId, "real-llm", {
  protocol: real.protocol,
  provider: real.provider ?? "test",
  model: real.model,
  api_key: real.api_key,
  base_url: real.base_url,
  proxy_url: real.proxy_url,
  openai_store: real.openai_store,
  max_tokens: 16384,
} as never);
await configService.setActiveLLM(userId, "real-llm");
console.log(`seeded ${userId} in ${dataDir}`);
