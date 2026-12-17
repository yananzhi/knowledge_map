/**
 * skills-routes.ts — 用户 Skill 管理端点（M10，E1–E5）。
 *
 * 契约见 docs/全面skill化/5. 基础设施plan_2/M10-用户Skill管理详细设计.md §2.2。
 * 本层只做 HTTP 适配（参数校验 / 状态码映射 / 日志），业务逻辑全在 SkillsService。
 * 双模式：desktop 与 server 都走 HttpTransport 直打本路由（零 IPC）。
 *
 * 状态码映射：INVALID_* / INVALID_CONTENT / TOO_LARGE → 400；BUILTIN_PROTECTED → 403；
 * NOT_FOUND → 404；ALREADY_EXISTS → 409；其余 → 500。
 * 红线：每个 4xx 前必 req.log.warn；每个 catch 必 req.log.error（禁空 catch）。
 */
import type { FastifyPluginCallback, FastifyReply, FastifyRequest } from "fastify";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { config } from "../config.js";
import { isValidUserId } from "../agents/path-guard.js";
import { SkillsService, SkillsServiceError } from "../services/skills-service.js";
import { ConfigService } from "../services/config-service.js";
import type { SkillSource } from "../agents/skills/types.js";
import type { SkillLoadKind } from "../agents/skills/types.js";
import { requestSharedSettings } from "./request-scope.js";

export interface SkillsRoutesOptions {
  /** Override the dataDir (used by tests). If omitted, reads the global config.dataDir. */
  dataDir?: string;
  /**
   * 审核用模型覆写（只给路由单测注 mock 用；生产恒缺席 ⇒ 用用户活跃配置建模）。
   * 与 ToolContext *ModelOverride 同族的显式 DI 缝。
   */
  reviewModel?: LanguageModelV3;
}

const ERROR_STATUS: Record<SkillsServiceError["code"], number> = {
  INVALID_USER_ID: 400,
  INVALID_SKILL_NAME: 400,
  INVALID_CONTENT: 400,
  TOO_LARGE: 400,
  BUILTIN_PROTECTED: 403,
  NOT_FOUND: 404,
  ALREADY_EXISTS: 409,
};

/** 把服务层判别式错误映射为 HTTP 响应；内部错误 500。 */
function fail(
  req: FastifyRequest,
  reply: FastifyReply,
  err: unknown,
  route: string,
  ctx: Record<string, unknown>,
): FastifyReply {
  if (err instanceof SkillsServiceError) {
    const status = ERROR_STATUS[err.code];
    req.log.warn({ ...ctx, code: err.code }, `skills: ${route} rejected`);
    return reply.code(status).send({ error: err.message, code: err.code });
  }
  req.log.error({ ...ctx, err }, `skills: ${route} failed`);
  return reply.code(500).send({ error: "Internal server error" });
}

export const skillsRoutes: FastifyPluginCallback<SkillsRoutesOptions> = (app, opts, done) => {
  const dataDir = opts.dataDir ?? config.dataDir;
  const service = new SkillsService(dataDir);
  const sharedServices = new Map<string, SkillsService>();

  /**
   * 技能属于「数据空间共享设置」：V1 读 `<space>/settings/skills`，
   * 旧布局读 `<root>/<userId>/skills`。测试可用 opts.dataDir 固定。
   */
  async function serviceOf(req: FastifyRequest): Promise<{ service: SkillsService; key: string }> {
    const userId = (req.params as { userId: string }).userId;
    if (opts.dataDir) return { service, key: userId };
    const target = await requestSharedSettings(req);
    let svc = sharedServices.get(target.dataDir);
    if (!svc) {
      svc = new SkillsService(target.dataDir);
      sharedServices.set(target.dataDir, svc);
    }
    return { service: svc, key: target.dirKey };
  }

  // E1：列表（内置 + 项目级 + 用户级）
  app.get<{ Params: { userId: string } }>(
    "/api/skills/:userId",
    async (req: FastifyRequest<{ Params: { userId: string } }>, reply: FastifyReply) => {
      const { userId } = req.params;
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, "skills: GET /api/skills/:userId — invalid userId");
        return reply.code(400).send({ error: "Invalid userId", code: "INVALID_USER_ID" });
      }
      try {
        const { service: svc, key } = await serviceOf(req);
        return await svc.listSkills(key);
      } catch (err) {
        return fail(req, reply, err, "GET /api/skills/:userId", { userId });
      }
    },
  );

  // E2：读单个（可选 ?source= 指定来源；缺省内置优先，否则用户级）
  app.get<{ Params: { userId: string; name: string }; Querystring: { source?: string } }>(
    "/api/skills/:userId/:name",
    async (
      req: FastifyRequest<{ Params: { userId: string; name: string }; Querystring: { source?: string } }>,
      reply: FastifyReply,
    ) => {
      const { userId, name } = req.params;
      const route = "GET /api/skills/:userId/:name";
      if (!isValidUserId(userId)) {
        req.log.warn({ userId, name }, `skills: ${route} — invalid userId`);
        return reply.code(400).send({ error: "Invalid userId", code: "INVALID_USER_ID" });
      }
      try {
        const { service: svc, key } = await serviceOf(req);
        return await svc.readSkill(key, name, parseSource(req.query.source, req, route));
      } catch (err) {
        return fail(req, reply, err, route, { userId, name });
      }
    },
  );

  // E3：新建。新口径给 `title`（展示名，任意字符）⇒ 服务端推导合法 Skill ID；老口径给 `name`（=ID）。
  app.post<{ Params: { userId: string }; Body: { name?: unknown; title?: unknown; raw?: unknown } }>(
    "/api/skills/:userId",
    async (
      req: FastifyRequest<{ Params: { userId: string }; Body: { name?: unknown; title?: unknown; raw?: unknown } }>,
      reply: FastifyReply,
    ) => {
      const { userId } = req.params;
      const route = "POST /api/skills/:userId";
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, `skills: ${route} — invalid userId`);
        return reply.code(400).send({ error: "Invalid userId", code: "INVALID_USER_ID" });
      }
      const body = (req.body ?? {}) as { name?: unknown; title?: unknown; raw?: unknown };
      if (typeof body.raw !== "string" || (typeof body.name !== "string" && typeof body.title !== "string")) {
        req.log.warn({ userId, name: body.name, title: body.title }, `skills: ${route} — body missing title/name or raw`);
        return reply.code(400).send({ error: "body 需要 raw（字符串）以及 title 或 name", code: "INVALID_CONTENT" });
      }
      try {
        const { service: svc, key } = await serviceOf(req);
        return await svc.createSkill(key, {
          raw: body.raw,
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(typeof body.title === "string" ? { title: body.title } : {}),
        });
      } catch (err) {
        return fail(req, reply, err, route, { userId, name: body.name, title: body.title });
      }
    },
  );

  // R7：审核草稿（保存链路与"检查"按钮共用；非阻塞——模型/解析失败返回空结论+error，不 500）
  app.post<{
    Params: { userId: string };
    Body: { kind?: unknown; title?: unknown; description?: unknown; instructions?: unknown };
  }>(
    "/api/skills/:userId/review",
    async (
      req: FastifyRequest<{
        Params: { userId: string };
        Body: { kind?: unknown; title?: unknown; description?: unknown; instructions?: unknown };
      }>,
      reply: FastifyReply,
    ) => {
      const { userId } = req.params;
      const route = "POST /api/skills/:userId/review";
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, `skills: ${route} — invalid userId`);
        return reply.code(400).send({ error: "Invalid userId", code: "INVALID_USER_ID" });
      }
      const body = (req.body ?? {}) as { kind?: unknown; title?: unknown; description?: unknown; instructions?: unknown };
      const kind: SkillLoadKind = body.kind === undefined ? "on-demand" : body.kind as SkillLoadKind;
      if (
        (body.kind !== undefined && body.kind !== "system" && body.kind !== "on-demand") ||
        typeof body.title !== "string" || body.title.trim().length === 0 ||
        typeof body.instructions !== "string" || body.instructions.trim().length === 0 ||
        (body.description !== undefined && typeof body.description !== "string")
      ) {
        req.log.warn({ userId, kind: body.kind }, `skills: ${route} — body 非法（要 kind?/title/instructions 非空）`);
        return reply.code(400).send({ error: "body 需要 title/instructions（非空字符串），kind 只能是 system/on-demand", code: "INVALID_CONTENT" });
      }
      try {
        const { service: svc, key } = await serviceOf(req);
        let model = opts.reviewModel;
        if (!model) {
          const settings = opts.dataDir
            ? { dataDir: opts.dataDir, dirKey: userId }
            : await requestSharedSettings(req);
          const llmConfig = await new ConfigService(settings.dataDir).getEffectiveLLMConfig(settings.dirKey);
          if (!llmConfig.api_key) {
            req.log.warn({ userId }, `skills: ${route} — no LLM configured`);
            return reply.code(400).send({ error: "未配置 LLM，无法审核", code: "NO_LLM_CONFIGURED" });
          }
          const { createModel } = await import("../services/llm/llm.js");
          // api_key 已由上面守卫验非空，此处收窄后必为 string
          model = createModel({ ...llmConfig, api_key: llmConfig.api_key });
        }
        return await svc.reviewDraft(
          key,
          {
            kind,
            title: (body.title as string).trim(),
            ...((body.description as string | undefined) !== undefined
              ? { description: body.description as string }
              : {}),
            instructions: body.instructions as string,
          },
          model,
        );
      } catch (err) {
        return fail(req, reply, err, route, { userId, kind });
      }
    },
  );

  // E4：覆盖写（URL 名与 frontmatter 名必须一致，改名请删+建）
  app.put<{ Params: { userId: string; name: string }; Body: { raw?: unknown } }>(
    "/api/skills/:userId/:name",
    async (
      req: FastifyRequest<{ Params: { userId: string; name: string }; Body: { raw?: unknown } }>,
      reply: FastifyReply,
    ) => {
      const { userId, name } = req.params;
      const route = "PUT /api/skills/:userId/:name";
      if (!isValidUserId(userId)) {
        req.log.warn({ userId, name }, `skills: ${route} — invalid userId`);
        return reply.code(400).send({ error: "Invalid userId", code: "INVALID_USER_ID" });
      }
      const body = (req.body ?? {}) as { raw?: unknown };
      if (typeof body.raw !== "string") {
        req.log.warn({ userId, name }, `skills: ${route} — body missing raw`);
        return reply.code(400).send({ error: "body 需要 raw（字符串）", code: "INVALID_CONTENT" });
      }
      try {
        const { service: svc, key } = await serviceOf(req);
        return await svc.writeSkill(key, { name, raw: body.raw });
      } catch (err) {
        return fail(req, reply, err, route, { userId, name });
      }
    },
  );

  // E5：删除
  app.delete<{ Params: { userId: string; name: string } }>(
    "/api/skills/:userId/:name",
    async (req: FastifyRequest<{ Params: { userId: string; name: string } }>, reply: FastifyReply) => {
      const { userId, name } = req.params;
      const route = "DELETE /api/skills/:userId/:name";
      if (!isValidUserId(userId)) {
        req.log.warn({ userId, name }, `skills: ${route} — invalid userId`);
        return reply.code(400).send({ error: "Invalid userId", code: "INVALID_USER_ID" });
      }
      try {
        const { service: svc, key } = await serviceOf(req);
        return await svc.deleteSkill(key, name);
      } catch (err) {
        return fail(req, reply, err, route, { userId, name });
      }
    },
  );

  // E6：启用/停用（重构 S3，D5 反转）。只写状态文件，不碰 SKILL.md；下一句话生效。
  app.patch<{ Params: { userId: string; name: string }; Body: { enabled?: unknown } }>(
    "/api/skills/:userId/:name/enabled",
    async (
      req: FastifyRequest<{ Params: { userId: string; name: string }; Body: { enabled?: unknown } }>,
      reply: FastifyReply,
    ) => {
      const { userId, name } = req.params;
      const route = "PATCH /api/skills/:userId/:name/enabled";
      if (!isValidUserId(userId)) {
        req.log.warn({ userId, name }, `skills: ${route} — invalid userId`);
        return reply.code(400).send({ error: "Invalid userId", code: "INVALID_USER_ID" });
      }
      const body = (req.body ?? {}) as { enabled?: unknown };
      if (typeof body.enabled !== "boolean") {
        req.log.warn({ userId, name }, `skills: ${route} — body missing enabled`);
        return reply.code(400).send({ error: "body 需要 enabled（布尔值）", code: "INVALID_CONTENT" });
      }
      try {
        const { service: svc, key } = await serviceOf(req);
        return await svc.setSkillEnabled(key, name, body.enabled);
      } catch (err) {
        return fail(req, reply, err, route, { userId, name });
      }
    },
  );

  done();
};

/** `?source=` 白名单解析；非法值 → 400（返回 null 表示"未指定"）。 */
function parseSource(
  raw: string | undefined,
  req: FastifyRequest,
  route: string,
): SkillSource | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "ts-builtin" || raw === "project-file" || raw === "user-file") return raw;
  req.log.warn({ source: raw }, `skills: ${route} — invalid source`);
  throw new SkillsServiceError("INVALID_SKILL_NAME", `非法 source "${raw}"`);
}
