import type { FastifyInstance, FastifyRequest } from "fastify";
import { streamText } from "ai";
import { z } from "zod";
import { ConfigService, LlmSettingsError } from "../services/config-service.js";
import { createModel } from "../services/llm/llm.js";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../services/chat-service.js";
import { UserConfigSchema, LLMConfigSchema, ContentGenConfigSchema, CURRENT_CONFIG_VERSION, LLM_CONFIG_FILE_FORMAT_VERSION, LLM_CONNECTION_FILE_FORMAT_VERSION } from "@knowledge-world/shared";
import { connectionModel, getThinkingCapability } from "@knowledge-world/shared";
import type { UserConfig } from "@knowledge-world/shared";
import { config } from "../config.js";
import { maskApiKey } from "../agents/path-guard.js";
import { redactApiKey } from "../services/logger.js";
import { reSeedForLanguage, resolveSeedDir } from "../services/seed-service.js";
import { listAvailableModels } from "../services/llm/list-models.js";
import { lookupModelMetadata } from "../services/model-metadata.js";
import { getSelectableConnectionModel } from "../services/session-llm-resolver.js";
import {
  requestDataRoot,
  requestSharedConfigService,
} from "./request-scope.js";
import { resolveRequestMapScope } from "../services/knowledge-maps/request-scope.js";

/** 共享配置（V1 = <space>/settings，键 = settings；旧布局 = <root>/<userId>）。 */
function sharedConfig(req: FastifyRequest): Promise<{ service: ConfigService; dirKey: string }> {
  return requestSharedConfigService(req);
}

function connectionErrorStatus(error: unknown): number {
  if (error instanceof LlmSettingsError) {
    if (error.code === "not-found") return 404;
    if (error.code === "missing-api-key") return 400;
    return 409;
  }
  return error instanceof z.ZodError ? 400 : 500;
}

function connectionErrorMessage(error: unknown): string {
  if (error instanceof LlmSettingsError) return error.message;
  if (error instanceof z.ZodError) return error.issues.map(issue => issue.path.join(".") + ": " + issue.message).join("; ");
  return "Could not save LLM settings";
}

/** Redact api_key from a request body for safe logging. */
function redactBody(body: Record<string, unknown>): Record<string, unknown> {
  if (!body || typeof body !== "object") return body;
  const result = { ...body };
  if (typeof result.api_key === "string") {
    result.api_key = redactApiKey(result.api_key);
  }
  if (result.config && typeof result.config === "object") {
    const cfg = { ...(result.config as Record<string, unknown>) };
    if (typeof cfg.api_key === "string") {
      cfg.api_key = redactApiKey(cfg.api_key);
    }
    result.config = cfg;
  }
  return result;
}

function maskConfigResponse(raw: Record<string, unknown>): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return raw;
  const result = { ...raw };
  if (result.llms && typeof result.llms === "object") {
    const llms: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(result.llms as Record<string, unknown>)) {
      if (val && typeof val === "object") {
        const entry = { ...(val as Record<string, unknown>) };
        if (typeof entry.api_key === "string") {
          entry.api_key = maskApiKey(entry.api_key);
        }
        llms[key] = entry;
      }
    }
    result.llms = llms;
  }
  return result;
}

/** 轻量目录组装（纯函数，可单测；api_key 永不进入返回）。 */
export function buildLlmCatalogResponse(userConfig: Pick<UserConfig, "llms" | "active_llm">): {
  models: Array<{
    name: string;
    provider: string;
    model: string;
    protocol: string;
    levels: string[];
    responses_levels: string[];
    default_level: string;
    requires_responses: boolean;
    vision: boolean | null;
    thinking_effort: string | null;
    is_active: boolean;
  }>;
  active_llm: string | null;
} {
  const llms = userConfig.llms ?? {};
  const models = Object.entries(llms).map(([name, llm]) => {
    const protoOk = llm.protocol === "openai" || llm.protocol === "openai-responses";
    const cap = protoOk ? getThinkingCapability(llm.model ?? "") : undefined;
    return {
      name,
      provider: llm.provider ?? "",
      model: llm.model ?? "",
      protocol: llm.protocol ?? "openai",
      levels: cap ? [...cap.levels] : [],
      responses_levels: cap?.responsesLevels ? [...cap.responsesLevels] : [],
      default_level: cap ? cap.defaultLevel : "omit",
      requires_responses: cap?.requiresResponses ?? false,
      vision: llm.vision ?? null,
      thinking_effort: llm.thinking_effort ?? null,
      is_active: userConfig.active_llm === name,
    };
  });
  return { models, active_llm: userConfig.active_llm ?? null };
}

export async function configRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/config/:userId", async (req) => {
    const { userId } = req.params as { userId: string };
    const { service: configService, dirKey } = await sharedConfig(req);
    const raw = await configService.readRawConfig(dirKey);
    return maskConfigResponse({ _version: CURRENT_CONFIG_VERSION, ...raw });
  });

  // 轻量 LLM 目录（P0-3 聊天框模型选择器用；永不含 api_key）。
  // 每项自带档位能力（levels 为空 = 无档位菜单，前端只显示模型行）。
  app.get("/api/config/:userId/llm-catalog", async (req) => {
    const { service: configService, dirKey } = await sharedConfig(req);
    const { llms, active_llm } = await configService.readConnections(dirKey);
    const active = active_llm && llms[active_llm];
    const models = Object.entries(llms).flatMap(([id, connection]) => connection.models.flatMap(row => {
      const model = connectionModel(connection, row.model);
      if (!model) return [];
      const entry = buildLlmCatalogResponse({ llms: { [connection.name]: model } }).models[0];
      return [{ ...entry, config_id: id, is_active: id === active_llm && row.model === connection.default_model, is_default: row.model === connection.default_model,
        context_window_tokens: row.context_window_tokens ?? null, max_tokens: row.max_tokens ?? null, available: !!getSelectableConnectionModel(connection, row.model) }];
    }));
    return { models, active_llm: active ? active.name : null };
  });

  // 导出单个 LLM 配置为 .kw-llm.json（安全策略：永不导出真实 API Key）
  app.get("/api/config/:userId/llms/:name/export", async (req, reply) => {
    const { userId, name } = req.params as { userId: string; name: string };

    const { service: configService, dirKey } = await sharedConfig(req);
    const userConfig = await configService.readConfig(dirKey);
    const llm = userConfig.llms?.[name];
    if (!llm) {
      req.log.warn({ userId, name }, "config: GET /api/config/:userId/llms/:name/export — not found");
      return reply.code(404).send({ error: `LLM config "${name}" not found` });
    }

    const exportData = {
      _format: "kw-llm-config" as const,
      _version: LLM_CONFIG_FILE_FORMAT_VERSION,
      name,
      config: {
        protocol: llm.protocol,
        provider: llm.provider,
        model: llm.model,
        api_key: "",
        base_url: llm.base_url,
        ...(llm.max_tokens != null && { max_tokens: llm.max_tokens }),
        ...(llm.proxy_url && { proxy_url: llm.proxy_url }),
        ...(llm.openai_store !== undefined && { openai_store: llm.openai_store }),
        ...(llm.thinking_mode && { thinking_mode: llm.thinking_mode }),
        ...(llm.thinking_budget != null && { thinking_budget: llm.thinking_budget }),
        ...(llm.thinking_effort && { thinking_effort: llm.thinking_effort }),
      },
    };

    return exportData;
  });

  app.put("/api/config/:userId", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const body = req.body as Record<string, unknown>;

    const parsed = UserConfigSchema.safeParse(body);
    if (!parsed.success) {
      req.log.warn({ userId, issues: parsed.error.issues }, "config: PUT /api/config/:userId validation failed");
      return reply.code(400).send({ error: "Invalid config", details: parsed.error.issues });
    }

    const { service: configService, dirKey } = await sharedConfig(req);
    await configService.updateLanguage(dirKey, parsed.data.language);
    return { ok: true };
  });

  app.patch("/api/config/:userId/auto-compaction", async (req, reply) => {
    const parsed = z.object({ enabled: z.boolean() }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid automatic compaction setting", details: parsed.error.issues });
    }
    const { service, dirKey } = await sharedConfig(req);
    await service.updateAutoCompactionEnabled(dirKey, parsed.data.enabled);
    return { ok: true };
  });

  const connectionsUrl = "/api/config/:userId/connections";
  app.get(connectionsUrl, async req => {
    const { service, dirKey } = await sharedConfig(req);
    const { state, migration_error } = await service.readConnectionSettings(dirKey);
    return {
      active_llm: state.active_llm ?? null,
      migration_error,
      connections: Object.entries(state.llms).map(([id, { api_key, ...connection }]) =>
        ({ id, ...connection, has_api_key: Boolean(api_key) })),
    };
  });

  app.post(connectionsUrl, async (req, reply) => {
    const { service, dirKey } = await sharedConfig(req);
    try {
      return reply.code(201).send({ id: await service.addConnection(dirKey, req.body) });
    } catch (error) {
      return reply.code(connectionErrorStatus(error)).send({ error: connectionErrorMessage(error) });
    }
  });

  app.put<{ Params: { id: string } }>(connectionsUrl + "/:id", async (req, reply) => {
    const { service, dirKey } = await sharedConfig(req);
    try {
      await service.updateConnection(dirKey, req.params.id, req.body);
      return { ok: true };
    } catch (error) {
      return reply.code(connectionErrorStatus(error)).send({ error: connectionErrorMessage(error) });
    }
  });

  app.delete<{ Params: { id: string } }>(connectionsUrl + "/:id", async (req, reply) => {
    const { service, dirKey } = await sharedConfig(req);
    try {
      await service.deleteConnection(dirKey, req.params.id);
      return { ok: true };
    } catch (error) {
      return reply.code(connectionErrorStatus(error)).send({ error: connectionErrorMessage(error) });
    }
  });

  app.post<{ Params: { id: string } }>(connectionsUrl + "/:id/copy", async (req, reply) => {
    const parsed = z.object({ name: z.string().trim().min(1) }).strict().safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Enter a new configuration name" });
    const { service, dirKey } = await sharedConfig(req);
    try {
      const id = await service.copyConnection(dirKey, req.params.id, parsed.data.name);
      return reply.code(201).send({ id, name: parsed.data.name });
    } catch (error) {
      return reply.code(connectionErrorStatus(error)).send({ error: connectionErrorMessage(error) });
    }
  });

  app.get<{ Params: { id: string } }>(connectionsUrl + "/:id/export", async (req, reply) => {
    const { service, dirKey } = await sharedConfig(req);
    const { llms } = await service.readConnections(dirKey);
    if (!Object.hasOwn(llms, req.params.id)) return reply.code(404).send({ error: "LLM configuration not found" });
    const { api_key: _key, ...connection } = llms[req.params.id];
    return { _format: "kw-llm-config", _version: LLM_CONNECTION_FILE_FORMAT_VERSION, name: connection.name, config: connection };
  });

  app.put(connectionsUrl + "/active", async (req, reply) => {
    const parsed = z.object({ id: z.string().min(1).nullable() }).strict().safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid active configuration" });
    const { service, dirKey } = await sharedConfig(req);
    try {
      await service.setActiveConnection(dirKey, parsed.data.id);
      return { ok: true };
    } catch (error) {
      return reply.code(connectionErrorStatus(error)).send({ error: connectionErrorMessage(error) });
    }
  });

  app.post("/api/config/:userId/llms", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const body = req.body as { name: string; config: Record<string, unknown> };
    req.log.info({ userId, body: redactBody(body) }, "config: POST /api/config/:userId/llms request received");

    if (!body.name?.trim()) {
      req.log.warn({ userId, body: redactBody(body) }, "config: POST /api/config/:userId/llms name is empty");
      return reply.code(400).send({ error: "name is required" });
    }

    const parsed = LLMConfigSchema.safeParse(body.config);
    if (!parsed.success) {
      req.log.warn({ userId, name: body.name, config: redactBody(body.config as Record<string, unknown>), issues: parsed.error.issues }, "config: POST /api/config/:userId/llms validation failed");
      return reply.code(400).send({ error: "Invalid LLM config", details: parsed.error.issues });
    }

    if (!parsed.data.api_key?.trim()) {
      req.log.warn({ userId, name: body.name }, "config: POST /api/config/:userId/llms api_key is required for new config");
      return reply.code(400).send({ error: "api_key is required when adding a new LLM config" });
    }

    try {
      const { service: configService, dirKey } = await sharedConfig(req);
      await configService.addLLMConfig(dirKey, body.name.trim(), parsed.data);
      return { ok: true };
    } catch (err) {
      req.log.error({ userId, name: body.name, err }, "config: POST /api/config/:userId/llms failed");
      return reply.code(409).send({ error: err instanceof Error ? err.message : "Conflict" });
    }
  });

  app.put("/api/config/:userId/llms/:name", async (req, reply) => {
    const { userId, name } = req.params as { userId: string; name: string };
    const body = req.body as Record<string, unknown>;
    req.log.info({ userId, name, body: redactBody(body) }, "config: PUT /api/config/:userId/llms/:name request received");

    const parsed = LLMConfigSchema.safeParse(body);
    if (!parsed.success) {
      req.log.warn({ userId, name, body: redactBody(body), issues: parsed.error.issues }, "config: PUT /api/config/:userId/llms/:name validation failed");
      return reply.code(400).send({ error: "Invalid LLM config", details: parsed.error.issues });
    }

    try {
      const newName = (body as any).new_name as string | undefined;
      const { service: configService, dirKey } = await sharedConfig(req);
      await configService.updateLLMConfig(dirKey, name, parsed.data, newName);
      return { ok: true };
    } catch (err) {
      req.log.error({ userId, name, err }, "config: PUT /api/config/:userId/llms/:name failed");
      return reply.code(404).send({ error: err instanceof Error ? err.message : "Not found" });
    }
  });

  app.delete("/api/config/:userId/llms/:name", async (req, reply) => {
    const { userId, name } = req.params as { userId: string; name: string };

    try {
      const { service: configService, dirKey } = await sharedConfig(req);
      await configService.deleteLLMConfig(dirKey, name);
      return { ok: true };
    } catch (err) {
      req.log.error({ userId, name, err }, "config: DELETE /api/config/:userId/llms/:name failed");
      return reply.code(404).send({ error: err instanceof Error ? err.message : "Not found" });
    }
  });

  app.put("/api/config/:userId/active-llm", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const body = req.body as { name: string | null };

    const name = body.name ?? null;
    try {
      const { service: configService, dirKey } = await sharedConfig(req);
      await configService.setActiveLLM(dirKey, name);
      return { ok: true };
    } catch (err) {
      req.log.error({ userId, name, err }, "config: PUT /api/config/:userId/active-llm failed");
      return reply.code(404).send({ error: err instanceof Error ? err.message : "Not found" });
    }
  });

  app.put("/api/config/:userId/content-gen", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const body = req.body as Record<string, unknown>;
    const contentGen = body.content_gen as Record<string, unknown> | undefined;

    const parsed = ContentGenConfigSchema.safeParse(contentGen);
    if (!parsed.success) {
      req.log.warn({ userId, body: redactBody(body), issues: parsed.error.issues }, "config: PUT /api/config/:userId/content-gen validation failed");
      return reply.code(400).send({ error: "Invalid content_gen config", details: parsed.error.issues });
    }

    try {
      const { service: configService, dirKey } = await sharedConfig(req);
      await configService.updateContentGen(dirKey, parsed.data, body.clear_visual_review_model === true);
      return { ok: true };
    } catch (err) {
      req.log.error({ userId, err }, "config: PUT /api/config/:userId/content-gen failed");
      return reply.code(500).send({ error: err instanceof Error ? err.message : "Internal error" });
    }
  });

  app.put("/api/config/:userId/accept-privacy-policy", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    try {
      const { service: configService, dirKey } = await sharedConfig(req);
      await configService.acceptPrivacyPolicy(dirKey);
      return { ok: true };
    } catch (err) {
      req.log.error({ userId, err }, "config: PUT /api/config/:userId/accept-privacy-policy failed");
      return reply.code(500).send({ error: err instanceof Error ? err.message : "Internal error" });
    }
  });

  app.post("/api/config/test-llm/:userId", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const body = req.body as Record<string, unknown>;
    req.log.info({ userId, body: redactBody(body) }, "config: POST /api/config/test-llm/:userId request received");
    const parsed = LLMConfigSchema.safeParse(body);
    if (!parsed.success) {
      req.log.warn({ userId, body: redactBody(body), issues: parsed.error.issues }, "config: POST /api/config/test-llm/:userId validation failed");
      return reply.code(400).send({ ok: false, error: "Invalid LLM config", details: parsed.error.issues });
    }

    // If no api_key provided, try to use the stored key from user config
    let testConfig = parsed.data;
    if (!testConfig.api_key) {
      const { service: configService, dirKey } = await sharedConfig(req);
      const userConfig = await configService.readConfig(dirKey);
      const configName = body.use_config_name as string | undefined;
      if (configName && userConfig.llms?.[configName]) {
        testConfig = { ...testConfig, api_key: userConfig.llms[configName].api_key };
      }
      if (typeof body.use_config_id === "string") {
        const state = await configService.readConnections(dirKey);
        if (Object.hasOwn(state.llms, body.use_config_id)) testConfig = { ...testConfig, api_key: state.llms[body.use_config_id].api_key };
      }
    }

    if (!testConfig.api_key) {
      req.log.warn({ userId }, "config: POST /api/config/test-llm/:userId — missing api_key");
      return reply.code(400).send({ ok: false, error: "API key is required for connectivity test" });
    }

    try {
      const model = createModel(testConfig as any);
      // Use streamText instead of generateText: some Anthropic-compatible proxies
      // (e.g. huolilink/GLM) return a non-standard response that generateText
      // cannot parse, but streamText handles correctly.
      const result = await streamText({
        model,
        prompt: "say hi",
        maxOutputTokens: testConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
        abortSignal: AbortSignal.timeout(120_000),  // 2min timeout
      });
      const text = await result.text;
      const finishReason = await result.finishReason;

      // Validate response content — protocol mismatch or model errors
      // can cause streamText to return empty text without throwing.
      if (!text || text.trim().length === 0) {
        let hint = "LLM 返回空响应";
        if (finishReason === "length") {
          hint = "LLM 响应被截断（maxOutputTokens 不够），可能是推理模型思考阶段耗尽了预算";
        } else if (finishReason === "other") {
          hint = "LLM 返回非标准响应，可能是协议不匹配";
          if (testConfig.protocol === "openai" && testConfig.base_url?.includes("anthropic")) {
            hint += " — base_url 含 'anthropic'，请尝试将协议改为 anthropic";
          } else if (testConfig.protocol === "anthropic" && !testConfig.base_url?.includes("anthropic")) {
            hint += " — base_url 不含 'anthropic'，请尝试将协议改为 openai";
          } else if (testConfig.protocol === "openai-responses" && testConfig.base_url?.includes("/responses")) {
            hint += " — Base URL 不应包含 /responses 后缀（如填了 https://.../v1/responses，请改为 https://.../v1）";
          }
        }
        return { ok: false, error: hint };
      }

      if (finishReason !== "stop" && finishReason !== "tool-calls") {
        return { ok: false, error: `LLM 异常结束：finishReason=${finishReason}，可能是协议不匹配或模型不可用` };
      }

      return { ok: true };
    } catch (err) {
      let errorMsg = err instanceof Error ? err.message : String(err);
      if (errorMsg.includes("Invalid JSON response")) {
        if (testConfig.protocol === "anthropic") {
          errorMsg += " — 可能原因：1) 协议不匹配，该端点可能是 OpenAI 兼容格式，请尝试将协议改为 openai; 2) base_url 可能需要包含路径前缀（如 /v1）";
        } else if (testConfig.protocol === "openai") {
          errorMsg += " — 可能原因：1) 协议不匹配，该端点可能是 Anthropic 格式，请尝试将协议改为 anthropic; 2) base_url 可能需要包含路径前缀（如 /v1）";
        } else if (testConfig.protocol === "openai-responses") {
          errorMsg += " — 可能原因：1) Base URL 不应包含 /responses 后缀（请改为 https://.../v1）; 2) 该端点可能不是 Responses API 格式，请尝试将协议改为 openai";
        } else {
          errorMsg += " — 可能原因：base_url 可能需要包含路径前缀（如 /v1）";
        }
      }
      const errorStack = err instanceof Error ? err.stack : undefined;
      req.log.error({ userId, protocol: testConfig.protocol, provider: testConfig.provider, model: testConfig.model, errMsg: errorMsg, stack: errorStack }, "config: POST /api/config/test-llm/:userId LLM call failed");
      return { ok: false, error: errorMsg };
    }
  });

  // Fetch available model list for a provider without making a chat call.
  // Mirrors POST /api/config/test-llm/:userId key resolution (use_config_name),
  // but hits the provider's /models endpoint via listAvailableModels.
  app.post("/api/config/list-models/:userId", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const body = req.body as Record<string, unknown>;
    req.log.info({ userId, body: redactBody(body) }, "config: POST /api/config/list-models/:userId request received");
    const parsed = LLMConfigSchema.safeParse(body);
    if (!parsed.success) {
      req.log.warn({ userId, body: redactBody(body), issues: parsed.error.issues }, "config: POST /api/config/list-models/:userId validation failed");
      return reply.code(400).send({ ok: false, error: "Invalid LLM config", details: parsed.error.issues });
    }

    let listConfig = parsed.data;
    if (!listConfig.api_key) {
      const { service: configService, dirKey } = await sharedConfig(req);
      const userConfig = await configService.readConfig(dirKey);
      const configName = body.use_config_name as string | undefined;
      if (configName && userConfig.llms?.[configName]) {
        listConfig = { ...listConfig, api_key: userConfig.llms[configName].api_key };
      }
      if (typeof body.use_config_id === "string") {
        const state = await configService.readConnections(dirKey);
        if (Object.hasOwn(state.llms, body.use_config_id)) listConfig = { ...listConfig, api_key: state.llms[body.use_config_id].api_key };
      }
    }

    if (!listConfig.api_key) {
      req.log.warn({ userId }, "config: POST /api/config/list-models/:userId — missing api_key");
      return reply.code(400).send({ ok: false, error: "API key is required to list models" });
    }

    try {
      // test-llm 用 120s 超时；列表端点只是单个 GET，60s 足够，但必须显式设超时
      // 防止对端挂死时请求无限悬挂。
      const result = await listAvailableModels(listConfig, { signal: AbortSignal.timeout(60_000) });
      req.log.info({ userId, protocol: listConfig.protocol, ok: result.ok, count: result.models.length }, "config: POST /api/config/list-models/:userId completed");
      if (!result.ok) {
        req.log.warn({ userId, protocol: listConfig.protocol, error: result.error }, "config: POST /api/config/list-models/:userId provider rejected request");
      }
      return result.ok ? { ok: true, models: result.models } : { ok: false, error: result.error };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      req.log.error({ userId, protocol: listConfig.protocol, errMsg: errorMsg }, "config: POST /api/config/list-models/:userId failed");
      return { ok: false, error: errorMsg };
    }
  });

  // Best-effort model metadata lookup by model ID (models.dev catalog).
  // 匹配不到/网络失败一律返回 {}，不向客户端报错。
  app.post("/api/config/model-metadata/:userId", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const parsed = z.object({
      model: z.string().trim().min(1),
      provider: z.string().optional(),
      base_url: z.string().optional(),
      protocol: z.string().optional(),
    }).safeParse(req.body);
    if (!parsed.success) return reply.send({});
    try {
      const metadata = await lookupModelMetadata(parsed.data);
      return metadata ?? {};
    } catch (err) {
      req.log.warn({ userId, model: parsed.data.model, err }, "config: POST /api/config/model-metadata/:userId failed");
      return {};
    }
  });

  // Re-seed user data when switching UI language. Only re-seeds if the user's
  // map.json still matches a pristine language seed map (i.e. the user has
  // not authored/edited knowledge nodes yet), so user data is never clobbered.
  // See reSeedForLanguage for the safety hash-comparison.
  app.post("/api/config/:userId/reseed", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const body = req.body as { language?: string };

    const langSchema = z.enum(["zh-CN", "zh-TW", "en-US"]);
    const parsed = langSchema.safeParse(body?.language);
    if (!parsed.success) {
      req.log.warn({ userId, language: body?.language }, "config: POST /api/config/:userId/reseed invalid language");
      return reply.code(400).send({ error: "Invalid language", details: parsed.error.issues });
    }

    const seedDir = resolveSeedDir();
    if (!seedDir) {
      req.log.warn({ userId }, "config: POST /api/config/:userId/reseed seed directory not found");
      return reply.code(409).send({ error: "Seed data not available" });
    }

    try {
      const mapScope = await resolveRequestMapScope(requestDataRoot(req), userId, {});
      const result = await reSeedForLanguage(mapScope.dirKey, mapScope.dataDir, seedDir, parsed.data);
      req.log.info({ userId, language: parsed.data, reseeded: result.reseeded, reason: result.reason }, "config: POST /api/config/:userId/reseed completed");
      return { ok: true, reseeded: result.reseeded, reason: result.reason };
    } catch (err) {
      req.log.error({ userId, language: parsed.data, err }, "config: POST /api/config/:userId/reseed failed");
      return reply.code(500).send({ error: err instanceof Error ? err.message : "Re-seed failed" });
    }
  });
}
