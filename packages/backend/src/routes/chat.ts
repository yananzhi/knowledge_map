import type { FastifyInstance } from "fastify";
import { ChatService } from "../services/chat-service.js";
import { ConfigService } from "../services/config-service.js";
import { ViewStateService } from "../services/view-state-service.js";
import { config } from "../config.js";
import { GitStateService } from "../services/git-state-service.js";
import { ReplayLogService } from "../services/replay-log-service.js";
import { MapService } from "../services/map-service.js";
import { registerChatSessionRoutes, type ChatSessionRouteContext } from "./chat-session-routes.js";
import { registerChatSendRoute, type ChatSendRouteContext } from "./chat-send-routes.js";
import { registerChatAttachmentRoutes } from "./chat-attachment-routes.js";
import { registerChatGuidanceRoute, type ChatGuidanceRouteContext } from "./chat-guidance-routes.js";
import { registerChatAbortRoute } from "./chat-abort-routes.js";
import { registerChatAskRoutes } from "./chat-ask-routes.js";
import { cacheStatsRoutes } from "./cache-stats-routes.js";

const chatService = new ChatService(config.dataDir);
export const configService = new ConfigService(config.dataDir);
const gitStateService = new GitStateService(config.dataDir);
const replayLogService = new ReplayLogService(config.dataDir);
const viewStateService = new ViewStateService(config.dataDir);

export async function chatRoutes(app: FastifyInstance): Promise<void> {
  const mapService = (app as FastifyInstance & { mapService: MapService }).mapService;

  const sessionCtx: ChatSessionRouteContext = { chatService, configService, gitStateService, viewStateService };
  registerChatSessionRoutes(app, sessionCtx);

  const sendCtx: ChatSendRouteContext = { chatService, configService, gitStateService, replayLogService, mapService };
  registerChatSendRoute(app, sendCtx);

  registerChatAttachmentRoutes(app);

  const guidanceCtx: ChatGuidanceRouteContext = { configService };
  registerChatGuidanceRoute(app, guidanceCtx);

  registerChatAbortRoute(app);
  registerChatAskRoutes(app);
  // M7-T13：用户态会话缓存端点（鉴权走全局 guard；dataDir 用全局 config）。
  await app.register(cacheStatsRoutes);
}
