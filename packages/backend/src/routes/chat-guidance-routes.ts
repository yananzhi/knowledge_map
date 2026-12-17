import type { FastifyInstance } from "fastify";
import { ConfigService } from "../services/config-service.js";
import { config } from "../config.js";
import { buildAgentContext } from "../agents/context.js";
import { generateChatGuidance } from "../agents/generate-chat-guidance.js";
import { logInfo, logWarn, redactApiKey } from "../services/logger.js";
import { FALLBACK_GUIDANCE } from "@knowledge-world/shared";
import {
  mapScopeOf,
  markMapScoped,
  requestConfigService,
  requestDataDir,
  scopedOr,
} from "./request-scope.js";

export interface ChatGuidanceRouteContext {
  configService: ConfigService;
}

export function registerChatGuidanceRoute(
  app: FastifyInstance,
  ctx: ChatGuidanceRouteContext,
): void {
  const { configService } = ctx;

  // --- Chat guidance endpoint ---
  app.get("/api/chat/:userId/guidance", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const query = req.query as { selected_node_id?: string };
    const dataDir = scopedOr(req, config.dataDir, requestDataDir);
    const scopedConfig = mapScopeOf(req) ? requestConfigService(req) : null;
    const configService = scopedConfig?.service ?? ctx.configService;
    const settingsKey = scopedConfig?.dirKey ?? userId;

    try {
      logInfo("[guidance-route] START", { userId, selected_node_id: query.selected_node_id ?? null, req_aborted: req.raw.aborted });

      const llmConfig = await configService.getEffectiveLLMConfig(settingsKey);

      logInfo("[guidance-route] LLM config resolved", {
        userId,
        protocol: llmConfig.protocol,
        provider: llmConfig.provider,
        model: llmConfig.model,
        base_url: llmConfig.base_url?.slice(0, 60),
        api_key_set: !!llmConfig.api_key,
        api_key_redacted: redactApiKey(llmConfig.api_key ?? ""),
      });

      const agentContext = await buildAgentContext(userId, dataDir, query.selected_node_id);

      logInfo("[guidance-route] agentContext built", {
        userId,
        selected_node: agentContext.selected_node?.label ?? null,
        map_subjects_count: agentContext.map_summary.subjects.length,
      });

      // Use req.raw's close signal only — do NOT add an outer setTimeout.
      // generateChatGuidance already uses chunkMs:3000 internally (resets on
      // each chunk), which is the right timeout for LLM streaming.  An outer
      // absolute timeout would abort the LLM before it finishes, always
      // returning fallback.
      const result = await generateChatGuidance(
        llmConfig as any,
        agentContext,
        undefined, // blank session
        undefined, // no model override
        req.raw.aborted ? AbortSignal.abort() : undefined,
        dataDir,
        userId,
      );

      logInfo("[guidance-route] DONE", {
        userId,
        selected_node_id: query.selected_node_id ?? null,
        words: result.words.map((w) => ({ text: w.text, message: w.message })),
        is_fallback: result.isFallback,
      });

      return { words: result.words, is_fallback: result.isFallback };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const errName = err instanceof Error ? err.constructor.name : "Unknown";
      const errStack = err instanceof Error ? err.stack?.slice(0, 500) : undefined;
      logWarn("[guidance-route] CATCH: returning fallback", {
        userId,
        selected_node_id: query.selected_node_id ?? null,
        error_name: errName,
        error_message: errMsg,
        error_stack: errStack,
      });

      return {
        words: FALLBACK_GUIDANCE,
        is_fallback: true,
      };
    }
  });
}
