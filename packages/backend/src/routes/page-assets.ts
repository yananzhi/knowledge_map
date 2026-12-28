import type { FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import { PAGE_ASSET_PREFIX } from "@knowledge-world/shared";
import { resolvePageAssetsDir } from "../services/page-assets.js";

/** Public distribution files; never serves user data or fetches a remote URL. */
export async function pageAssetRoutes(app: FastifyInstance): Promise<void> {
  await app.register(fastifyStatic, {
    root: resolvePageAssetsDir(),
    prefix: PAGE_ASSET_PREFIX,
    decorateReply: false,
    index: false,
    maxAge: "1y",
    immutable: true,
    setHeaders(response) {
      // Font requests from the desktop's opaque srcDoc origin need CORS.
      response.setHeader("Access-Control-Allow-Origin", "*");
      response.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    },
  });
}
