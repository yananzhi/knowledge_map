import type { FastifyPluginCallback, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { SelectionPromptsPutBodySchema } from "@knowledge-world/shared";
import { isValidUserId } from "../agents/path-guard.js";
import { SelectionPromptsService } from "../services/selection-prompts-service.js";
import { requestSharedSettings } from "./request-scope.js";

export interface SelectionPromptsRoutesOptions {
  /** 测试可传固定目录（此时以 userId 作为存储键）。 */
  dataDir?: string;
}

/**
 * 划选菜单预设提示词端点（跨设备共享，存后端共享设置空间）。
 *
 * GET /api/selection-prompts/:userId → { prompts, customized }
 * PUT /api/selection-prompts/:userId → { prompts, customized: true }
 *
 * 鉴权：挂 /api/* 下，继承全局 cookie guard。
 * 存储：V1 = <space>/settings/selection-prompts.json（旧布局 = <root>/<userId>/selection-prompts.json）。
 */
export const selectionPromptsRoutes: FastifyPluginCallback<SelectionPromptsRoutesOptions> = (
  app, opts, done,
) => {
  const services = new Map<string, SelectionPromptsService>();
  const serviceFor = (dataDir: string): SelectionPromptsService => {
    let svc = services.get(dataDir);
    if (!svc) {
      svc = new SelectionPromptsService(dataDir);
      services.set(dataDir, svc);
    }
    return svc;
  };

  async function targetOf(req: FastifyRequest, userId: string): Promise<{ service: SelectionPromptsService; key: string }> {
    if (opts.dataDir) return { service: serviceFor(opts.dataDir), key: userId };
    const target = await requestSharedSettings(req);
    return { service: serviceFor(target.dataDir), key: target.dirKey };
  }

  app.get<{ Params: { userId: string } }>(
    "/api/selection-prompts/:userId",
    async (req, reply) => {
      const { userId } = req.params;
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, "selection-prompts: GET — invalid userId");
        return reply.code(400).send({ error: "Invalid userId" });
      }
      try {
        const { service, key } = await targetOf(req, userId);
        return await service.readPrompts(key);
      } catch (err) {
        req.log.error({ userId, err }, "selection-prompts: GET /api/selection-prompts/:userId failed");
        return reply.code(500).send({ error: "Failed to read selection prompts" });
      }
    },
  );

  app.put<{ Params: { userId: string }; Body: unknown }>(
    "/api/selection-prompts/:userId",
    async (req, reply) => {
      const { userId } = req.params;
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, "selection-prompts: PUT — invalid userId");
        return reply.code(400).send({ error: "Invalid userId" });
      }
      let parsed: ReturnType<typeof SelectionPromptsPutBodySchema.parse>;
      try {
        parsed = SelectionPromptsPutBodySchema.parse(req.body ?? {});
      } catch (err) {
        if (err instanceof ZodError) {
          req.log.warn({ userId, issues: err.issues }, "selection-prompts: PUT validation failed");
        } else {
          req.log.warn({ userId, err }, "selection-prompts: PUT validation failed");
        }
        return reply.code(400).send({ error: "Invalid selection prompts body" });
      }
      try {
        const { service, key } = await targetOf(req, userId);
        const prompts = await service.savePrompts(key, parsed.prompts);
        return { prompts, customized: true };
      } catch (err) {
        req.log.error({ userId, err }, "selection-prompts: PUT /api/selection-prompts/:userId failed");
        return reply.code(500).send({ error: "Failed to write selection prompts" });
      }
    },
  );

  done();
};
