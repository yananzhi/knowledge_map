/**
 * Standalone process wrapper for the E2E global Mock LLM server.
 * Started detached by global-mock-llm-setup.ts, killed by teardown.
 */
import { startMockLlmServer } from "./mock-llm-server.js";

const port = parseInt(process.env.KW_E2E_MOCK_LLM_PORT ?? "18599", 10);
const server = await startMockLlmServer({ port });
console.log(`MOCK_LLM_READY ${server.baseUrl}`);
for (const signal of ["SIGTERM", "SIGINT", "SIGBREAK"] as const) {
  process.on(signal, () => {
    void server.close().catch(() => undefined).finally(() => process.exit(0));
  });
}
// Keep event loop alive until killed.
setInterval(() => undefined, 2 ** 30);
