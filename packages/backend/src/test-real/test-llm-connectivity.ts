/**
 * LLM Connectivity Test — scans llm-test-configs/ for real API configs and tests them.
 *
 * - If llm-test-config.json exists → run connectivity tests for each config
 * - If not found → SKIP (pass with no tests run)
 * - API keys live in the config file, which is gitignored
 *
 * Run: cd packages/backend && npx tsx src/test-real/test-llm-connectivity.ts
 */

import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { streamText } from "ai";
import { createModel, type LLMConfig } from "../services/llm/llm.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface LLMTestConfig {
  name: string;
  protocol: "openai" | "anthropic";
  base_url: string;
  model: string;
  api_key: string;
  expect_ok?: boolean;  // default true
}

interface LLMTestConfigFile {
  description?: string;
  configs: LLMTestConfig[];
}

const CONFIG_DIR = path.join(__dirname, "llm-test-configs");
const CONFIG_FILE = path.join(CONFIG_DIR, "llm-test-config.json");

async function testConnectivity(config: LLMTestConfig): Promise<{
  ok: boolean;
  text: string;
  finishReason: string;
  durationMs: number;
}> {
  const start = Date.now();
  const model = createModel({ ...config, provider: config.name } as LLMConfig);
  const result = await streamText({
    model,
    prompt: "say hi",
    maxOutputTokens: 10000,
    abortSignal: AbortSignal.timeout(120_000),
  });
  const text = await result.text;
  const finishReason = await result.finishReason;
  const durationMs = Date.now() - start;
  const ok = text.trim().length > 0 && (finishReason === "stop" || finishReason === "tool-calls");
  return { ok, text, finishReason, durationMs };
}

async function main() {
  console.log("=== LLM Connectivity Test ===\n");

  // Check if config file exists
  if (!await fse.pathExists(CONFIG_FILE)) {
    console.log(`Config file not found: ${CONFIG_FILE}`);
    console.log("SKIP — no LLM test configs available.\n");
    console.log("To add configs, create llm-test-configs/llm-test-config.json");
    console.log("See llm-test-configs/llm-test-config.schema.json for the format.\n");
    console.log("=== Results: SKIP (0 tests) ===");
    process.exit(0);
  }

  // Load config
  const raw = await fse.readJson(CONFIG_FILE);
  const configFile = raw as LLMTestConfigFile;

  if (!configFile.configs || configFile.configs.length === 0) {
    console.log("Config file has no configs. SKIP.\n");
    console.log("=== Results: SKIP (0 tests) ===");
    process.exit(0);
  }

  console.log(`Loaded ${configFile.configs.length} config(s) from llm-test-config.json`);
  if (configFile.description) {
    console.log(`  Description: ${configFile.description}`);
  }
  console.log();

  let passed = 0;
  let failed = 0;

  for (const config of configFile.configs) {
    const expectOk = config.expect_ok !== false;  // default true
    process.stdout.write(`  ${config.name} [${config.protocol}] (${config.base_url.replace(/^https?:\/\//, "").split("/")[0]}...) ... `);

    try {
      const result = await testConnectivity(config);
      const match = result.ok === expectOk;

      if (match) {
        passed++;
        const textPreview = result.text.slice(0, 60).replace(/\n/g, " ");
        console.log(`✅ PASS (ok=${result.ok}, finishReason=${result.finishReason}, ${result.durationMs}ms, "${textPreview}")`);
      } else {
        failed++;
        const textPreview = result.text.slice(0, 80).replace(/\n/g, " ");
        console.log(`❌ FAIL (expected ok=${expectOk}, got ok=${result.ok}, finishReason=${result.finishReason}, ${result.durationMs}ms, "${textPreview}")`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!expectOk) {
        passed++;
        console.log(`✅ PASS (threw as expected: ${msg.slice(0, 80)})`);
      } else {
        failed++;
        console.log(`❌ FAIL (threw: ${msg.slice(0, 80)})`);
      }
    }
  }

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
