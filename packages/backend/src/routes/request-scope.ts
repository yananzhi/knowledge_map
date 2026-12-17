/**
 * routes/request-scope.ts — 路由层的地图范围适配（I06）。
 *
 * 两个职责：
 *   1. 全局 preHandler：对登记了 `config.mapScope` 的路由，解析用户/地图范围，
 *      把 `params.userId` 换成服务层使用的目录键（V1 = mapId），并挂 `req.mapScope`。
 *   2. 路由注册助手：同一条业务 handler 同时挂旧地址
 *      （`/api/map/:userId/…`）与显式地图地址
 *      （`/api/users/:userId/maps/:mapId/map/…`）。
 *
 * 只替换地址与数据根，不复制业务逻辑；未登记 `mapScope` 的路由行为不变。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest, HTTPMethods } from "fastify";
import { ChatService } from "../services/chat-service.js";
import { ConfigService } from "../services/config-service.js";
import { GitStateService } from "../services/git-state-service.js";
import { MapScopeError, httpStatusForMapError } from "../services/knowledge-maps/errors.js";
import { resolveRequestMapScope, resolveSharedSettingsForUser, type RequestMapScope } from "../services/knowledge-maps/request-scope.js";
import { MapService } from "../services/map-service.js";
import { ReplayLogService } from "../services/replay-log-service.js";
import { ViewStateService } from "../services/view-state-service.js";

type RequestWithScope = FastifyRequest & { mapScope?: RequestMapScope | null };

/** 进程内按数据根缓存服务实例（写锁/revision 都按 dataDir 共享）。 */
const MAP_SERVICES = new Map<string, MapService>();
const GIT_SERVICES = new Map<string, GitStateService>();
const CHAT_SERVICES = new Map<string, ChatService>();
const VIEW_STATE_SERVICES = new Map<string, ViewStateService>();
const REPLAY_LOG_SERVICES = new Map<string, ReplayLogService>();
const CONFIG_SERVICES = new Map<string, ConfigService>();

function cached<T>(map: Map<string, T>, key: string, create: () => T): T {
  let service = map.get(key);
  if (!service) {
    service = create();
    map.set(key, service);
  }
  return service;
}

function mapServiceFor(dataDir: string): MapService {
  return cached(MAP_SERVICES, dataDir, () => new MapService(dataDir));
}

function gitServiceFor(dataDir: string): GitStateService {
  return cached(GIT_SERVICES, dataDir, () => new GitStateService(dataDir));
}

/** 会话服务（按数据根缓存；V1 用 <space>/maps，会话随 mapId 目录隔离）。 */
export function requestChatService(req: FastifyRequest): ChatService {
  return cached(CHAT_SERVICES, requestDataDir(req), () => new ChatService(requestDataDir(req)));
}

/** 视图状态服务（地图内状态）。 */
export function requestViewStateService(req: FastifyRequest): ViewStateService {
  return cached(VIEW_STATE_SERVICES, requestDataDir(req), () => new ViewStateService(requestDataDir(req)));
}

/** 回放日志服务（地图内运行记录）。 */
export function requestReplayLogService(req: FastifyRequest): ReplayLogService {
  return cached(REPLAY_LOG_SERVICES, requestDataDir(req), () => new ReplayLogService(requestDataDir(req)));
}

/**
 * 共享配置服务：V1 读 `<space>/settings/config.json`，dirKey = "settings"；
 * 旧布局读 `<root>/<userId>/config.json`，dirKey = userId。
 */
export function requestConfigService(req: FastifyRequest): {
  readonly service: ConfigService;
  readonly dirKey: string;
} {
  const target = requestSharedSettingsTarget(req);
  return {
    service: cached(CONFIG_SERVICES, target.dataDir, () => new ConfigService(target.dataDir)),
    dirKey: target.dirKey,
  };
}

/** 当前请求的数据根（V1 = 数据根，不是 <space>/maps）。 */
export function requestDataRoot(req: FastifyRequest): string {
  const app = req.server as FastifyInstance & { dataRoot?: string };
  if (typeof app.dataRoot === "string") return app.dataRoot;
  const scope = mapScopeOf(req);
  if (scope) return scope.layout === "v1" && scope.space ? scope.space.spaceRoot : scope.dataDir;
  return requestDataDir(req);
}

/**
 * 共享设置目标（异步版）：即使路由没有地图范围，也按布局解析到
 * `<space>/settings`（V1）或 `<root>/<userId>`（旧布局）。
 */
export async function requestSharedSettings(req: FastifyRequest): Promise<SharedSettingsTarget> {
  const scope = mapScopeOf(req);
  if (scope?.space) return { dataDir: scope.space.spaceRoot, dirKey: "settings" };
  const userId = (req.params as { userId?: string }).userId ?? "";
  const resolved = await resolveSharedSettingsForUser(requestDataRoot(req), userId);
  return { dataDir: resolved.dataDir, dirKey: resolved.dirKey };
}

/** 共享配置服务 + 键（配置/技能/依赖树共用）。 */
export async function requestSharedConfigService(req: FastifyRequest): Promise<{
  readonly service: ConfigService;
  readonly dirKey: string;
}> {
  const target = await requestSharedSettings(req);
  return {
    service: cached(CONFIG_SERVICES, target.dataDir, () => new ConfigService(target.dataDir)),
    dirKey: target.dirKey,
  };
}

/**
 * 有地图范围时用 scoped 实现，否则沿用测试/旧路径注入的实例。
 *
 * 供「ctx 注入实例」的老路由平滑迁移：生产环境（接了 hook）走范围解析，
 * 单测直接构造路由时仍用注入实例，避免测试全部重写。
 */
export function scopedOr<T>(req: FastifyRequest, fallback: T, scoped: (req: FastifyRequest) => T): T {
  return mapScopeOf(req) ? scoped(req) : fallback;
}

/** 当前请求的地图范围（未接 hook 的路由/测试为 null）。 */
export function mapScopeOf(req: FastifyRequest): RequestMapScope | null {
  return (req as RequestWithScope).mapScope ?? null;
}

/** 当前请求的数据根（旧布局 = app 上装饰的 MapService 的 dataDir；V1 = <space>/maps）。 */
function requestRoot(req: FastifyRequest): string {
  const scope = mapScopeOf(req);
  if (scope) return scope.dataDir;
  const app = req.server as FastifyInstance & { mapService?: MapService };
  if (!app.mapService) {
    // 生产环境 app.ts 必然 decorate；这里抛错比静默落到 config.dataDir 更安全
    // （也避免为拿默认值 import config.js 触发 .env 副作用）。
    throw new Error("request-scope: app.mapService decoration missing");
  }
  return app.mapService.dataDir;
}

/** 交给业务服务的 dataDir（旧布局/未接 hook 时沿用 app 上装饰实例的 dataDir）。 */
export function requestDataDir(req: FastifyRequest): string {
  return requestRoot(req);
}

/** 共享设置（LLM 配置/技能/依赖树）的读取目标。 */
export interface SharedSettingsTarget {
  readonly dataDir: string;
  readonly dirKey: string;
}

/**
 * 共享设置目标：V1 = `<space>/settings`（dataDir=spaceRoot、键=settings）；
 * 旧布局 = `<root>/<userId>`（dataDir=数据根、键=userId）。
 */
export function requestSharedSettingsTarget(req: FastifyRequest): SharedSettingsTarget {
  const scope = mapScopeOf(req);
  if (scope?.space) return { dataDir: scope.space.spaceRoot, dirKey: "settings" };
  const userId = (req.params as { userId?: string }).userId ?? "";
  return { dataDir: requestDataDir(req), dirKey: userId };
}

/**
 * 地图范围服务实例。
 * V1 用 `<space>/maps` 作 dataDir（同一实例内按 mapId 分键，写锁共享）；
 * 其它情况沿用 app 上装饰的单实例，保持既有 revision 语义。
 */
export function requestMapService(req: FastifyRequest): MapService {
  const scope = mapScopeOf(req);
  if (!scope || scope.layout !== "v1") {
    const app = req.server as FastifyInstance & { mapService?: MapService };
    if (app.mapService) return app.mapService;
  }
  return mapServiceFor(requestRoot(req));
}

/** Git 服务实例（按 dataDir 缓存；V1 的提交落在地图目录内）。 */
export function requestGitService(req: FastifyRequest): GitStateService {
  return gitServiceFor(requestDataDir(req));
}

/**
 * 已接入地图范围的资源前缀（I06 逐批转换）。显式地址
 * `/api/users/{u}/maps/{m}/{prefix}/{rest}` 改写为 `/api/{prefix}/{m}/{rest}`。
 *
 * 未列出的资源仍只接受旧地址，避免显式地址被改写到尚未按图隔离的服务上。
 */
const LEGACY_MAP_PREFIXES = [
  "debug/batch-control",
  "debug/batches",
  "debug/reviews",
  "batches",
  "replay",
  "map",
  "pages",
  "search",
  "history",
  "quiz-result",
  "quiz-evaluation",
  "wrongbook",
  "learning-plans",
  "profile",
  "view-state",
  "share",
  "nodes",
  "chat",
  "traces",
].sort((a, b) => b.length - a.length);

export interface ExplicitMapAddress {
  readonly userId: string;
  readonly mapId: string;
}

/** 解析显式地址（`/api/users/{userId}/maps/{mapId}/…`）。 */
export function parseExplicitMapUrl(rawUrl: string): ExplicitMapAddress | null {
  const pathname = rawUrl.split("?")[0] ?? rawUrl;
  const match = /^\/api\/users\/([^/]+)\/maps\/([^/]+)\//.exec(pathname);
  if (!match) return null;
  return { userId: match[1], mapId: match[2] };
}

/**
 * Fastify `rewriteUrl`：把显式地图地址改写到同一套旧路由上。
 *
 *   /api/users/u/maps/m/map/stats  → /api/map/m/stats
 *   /api/users/u/maps/m/pages/n/f  → /api/pages/m/n/f
 *
 * 只有登记在 MAP_FAMILIES 的资源才改写；清单/迁移/归档等管理地址保持原样。
 * 真实 userId 由 hook 从 `req.raw.url` 读回，不依赖改写后的参数。
 */
export function rewriteExplicitMapUrl(rawUrl: string): string {
  const [pathname, search] = rawUrl.split("?");
  const match = /^\/api\/users\/[^/]+\/maps\/([^/]+)\/(.*)$/.exec(pathname ?? "");
  if (!match) return rawUrl;
  const mapId = match[1];
  const rest = match[2] ?? "";
  // MCP 的 userId 不在资源名之后，单独处理（显式地图支持 I06.3）。
  const mcpNodes = /^mcp\/v1\/nodes\/(.*)$/.exec(rest);
  if (mcpNodes) {
    return `/api/mcp/v1/nodes/${mapId}/${mcpNodes[1]}${search !== undefined ? `?${search}` : ""}`;
  }
  const mcpUsers = /^mcp\/v1\/users\/(.*)$/.exec(rest);
  if (mcpUsers) {
    return `/api/mcp/v1/users/${mapId}/${mcpUsers[1]}${search !== undefined ? `?${search}` : ""}`;
  }
  for (const prefix of LEGACY_MAP_PREFIXES) {
    if (rest === prefix || rest.startsWith(`${prefix}/`)) {
      const tail = rest.slice(prefix.length);
      return `/api/${prefix}/${mapId}${tail}${search !== undefined ? `?${search}` : ""}`;
    }
  }
  return rawUrl;
}

/** Fastify `rewriteUrl` 选项适配（Fastify 传原始请求对象，不是 URL 字符串）。 */
export function rewriteExplicitMapRequest(req: { url?: string | undefined }): string {
  const url = req.url ?? "/";
  const explicit = parseExplicitMapUrl(url);
  // rewriteUrl 之后 raw.url 会被替换，真实身份只能在这里暂存（WeakMap 不阻止回收）。
  if (explicit) EXPLICIT_BY_RAW.set(req, explicit);
  return rewriteExplicitMapUrl(url);
}

const EXPLICIT_BY_RAW = new WeakMap<object, ExplicitMapAddress>();

/** 取回 rewriteUrl 阶段暂存的显式地址（没有则为 null）。 */
export function explicitMapAddressOf(raw: object): ExplicitMapAddress | null {
  return EXPLICIT_BY_RAW.get(raw) ?? null;
}

export interface ScopedRouteOptions {
  /** 归档图是否可访问（只读历史/预览入口显式打开）。 */
  readonly allowArchived?: boolean;
}

export function routeConfig(options: ScopedRouteOptions | undefined): {
  mapScope: true;
  allowArchived: boolean;
} {
  return { mapScope: true, allowArchived: options?.allowArchived ?? false };
}

/**
 * 把一个路由插件内**随后注册**的所有路由标记为地图范围路由。
 *
 * 用于已有大量 `app.get<{ Params: … }>(…)` 调用、不想逐条改签名的文件；
 * 没有 `:userId` 段的路由不受影响（hook 直接返回）。
 */
export function markMapScoped(app: FastifyInstance): void {
  app.addHook("onRoute", (routeOptions) => {
    const existing = (routeOptions.config ?? {}) as Record<string, unknown>;
    routeOptions.config = { ...existing, mapScope: true };
  });
}

/**
 * 注册一条地图范围路由。
 *
 * 显式地址由 Fastify `rewriteUrl`（{@link rewriteExplicitMapUrl}）统一改写，
 * 这里只登记旧地址 + `config.mapScope`，handler 只读 `params.userId`
 * （hook 已替换成目录键），无需感知布局。
 */
export function scopedRoute(
  app: FastifyInstance,
  method: "get" | "post" | "put" | "patch" | "delete",
  legacyUrl: string,
  handler: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown> | unknown,
  options?: ScopedRouteOptions,
): void {
  app.route({
    method: method.toUpperCase() as HTTPMethods,
    url: legacyUrl,
    config: routeConfig(options),
    handler,
  });
}

/**
 * 全局范围 hook。注册顺序：鉴权之后、业务路由之前。
 *
 * 错误直接在这里回写（不再进入 handler）：地图不存在/已归档/布局未知都带 code，
 * 前端按 code 显示恢复入口。
 */
export async function registerMapScopeHook(app: FastifyInstance, dataRoot: string): Promise<void> {
  if (!app.hasRequestDecorator("mapScope")) {
    app.decorateRequest("mapScope", null);
  }
  if (!app.hasDecorator("dataRoot")) {
    app.decorate("dataRoot", dataRoot);
  }
  app.addHook("preHandler", async (req, reply) => {
    const routeConfigValue = req.routeOptions.config as
      | { mapScope?: boolean; allowArchived?: boolean }
      | undefined;
    if (!routeConfigValue?.mapScope) return;

    const params = req.params as { userId?: string; mapId?: string };
    // 显式地址已被 rewriteUrl 改写到旧路由，真实 userId/mapId 只能从原始请求读。
    const explicit = explicitMapAddressOf(req.raw) ?? parseExplicitMapUrl(req.raw.url ?? req.url);
    const userId = explicit?.userId ?? params.userId;
    if (!userId) return;

    const allowArchived = routeConfigValue.allowArchived === true || req.method === "GET" || req.method === "HEAD";
    try {
      const scope = await resolveRequestMapScope(dataRoot, userId, {
        mapId: explicit?.mapId ?? params.mapId ?? null,
        allowArchived,
      });
      (req as RequestWithScope).mapScope = scope;
      // 下游业务服务只认目录键。
      params.userId = scope.dirKey;
    } catch (err) {
      const requestedMapId = explicit?.mapId ?? params.mapId ?? null;
      if (err instanceof MapScopeError) {
        req.log.warn(
          { userId, mapId: requestedMapId, code: err.code, details: err.details },
          "request-scope: map scope rejected",
        );
        return reply.code(httpStatusForMapError(err.code)).send({
          error: err.message,
          code: err.code,
        });
      }
      req.log.error({ userId, mapId: requestedMapId, err }, "request-scope: resolve failed");
      return reply.code(500).send({ error: "Failed to resolve map scope" });
    }
  });
}
