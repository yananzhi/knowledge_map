import path from "node:path";
import { randomUUID } from "node:crypto";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "../services/map-service.js";
import { ChatService } from "../services/chat-service.js";
import { ConfigService } from "../services/config-service.js";
import { createMockModel, type MockLLMResponse } from "../agents/mock-llm.js";
import { executeAgentFlow, type AgentFlowInput, type SSEEvent } from "../agents/agent-flow.js";
import { collectSSEEvents } from "../agents/sse-helpers.js";

const VALID_LLM_CONFIG = {
  protocol: "openai" as const,
  provider: "mock",
  model: "mock-model",
  api_key: "test-key",
  base_url: "http://localhost:1234/v1",
};

export class TestContext {
  dataDir: string;
  mapService: MapService;
  chatService: ChatService;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.mapService = new MapService(dataDir);
    this.chatService = new ChatService(dataDir);
  }

  async initUser(userId: string, rootChildren: Array<{ id: string; label: string }>): Promise<void> {
    await this.mapService.initUser(userId, rootChildren);
    // Write a valid LLM config so getEffectiveLLMConfig returns api_key.
    // Without this, agent-flow yields "LLM API key not configured" error.
    const configService = new ConfigService(this.dataDir);
    await configService.addLLMConfig(userId, "mock-llm", VALID_LLM_CONFIG);
    await configService.setActiveLLM(userId, "mock-llm");
  }

  async runAgentFlow(
    userId: string,
    userMessage: string,
    mockResponse: MockLLMResponse,
    selectedNodeId?: string | null,
    options?: { introGenerationMode?: "simple" | "single-file"; onWriteTool?: () => void },
  ): Promise<SSEEvent[]> {
    // Ensure an active session exists so appendMessage has a target
    const index = await this.chatService.readIndex(userId);
    if (!index.active_session_id) {
      await this.chatService.createSession(userId);
    }

    // Read active session ID after ensuring session exists, then pass it
    // as sessionId so agent-flow uses the captured value (not re-reading
    // active_session_id at save time). This matches production behavior
    // where both HTTP route and IPC handler capture sessionId at request start.
    const currentIndex = await this.chatService.readIndex(userId);
    const sessionId = currentIndex.active_session_id;

    const model = createMockModel(mockResponse);
    const input: AgentFlowInput = {
      userId,
      userMessage,
      selectedNodeId,
      dataDir: this.dataDir,
      llmConfig: VALID_LLM_CONFIG,
      modelOverride: model as any,
      sessionId,
      introGenerationMode: options?.introGenerationMode,
      introModelOverride: model as any,
      onWriteTool: options?.onWriteTool,
    };
    const generator = executeAgentFlow(input);
    return collectSSEEvents(generator);
  }
}

/**
 * Global test directory counter — must persist across module boundaries.
 *
 * Under `node --test`, multiple test files are loaded as separate modules in
 * the SAME process. A module-level `let counter = 0` resets to 0 for each
 * file, so two files that both call createTestDir() at the same counter value
 * generate the same directory path (`data-test-agent-flow-{pid}-{n}`). At
 * concurrency ≥ 2 this causes data bleeding between tests (one test's session
 * files appear in another's data dir, producing flaky assertion failures).
 *
 * Using globalThis ensures the counter is shared across all modules in the
 * process, so every createTestDir() call gets a unique number. The UUID also
 * prevents collisions with stale directories after Windows reuses a process ID.
 */
const globalForTestDirs = globalThis as unknown as { __kwTestDirCounter?: number };
if (typeof globalForTestDirs.__kwTestDirCounter !== "number") {
  globalForTestDirs.__kwTestDirCounter = 0;
}

export function createTestDir(): string {
  globalForTestDirs.__kwTestDirCounter = (globalForTestDirs.__kwTestDirCounter ?? 0) + 1;
  return path.join(
    process.cwd(),
    `data-test-agent-flow-${process.pid}-${globalForTestDirs.__kwTestDirCounter}-${randomUUID()}`,
  );
}

export async function cleanupTestDir(dir: string): Promise<void> {
  await removeDirWithRetry(dir);
}
