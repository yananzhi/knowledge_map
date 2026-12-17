import type { FastifyRequest } from "fastify";
import type { NoteScope } from "@knowledge-world/shared";
import { NoteService } from "../services/notes/note-service.js";
import { NoteStore } from "../services/notes/note-store.js";
import { NoteAssets } from "../services/notes/note-assets.js";
import {
  mapScopeOf,
  requestDataDir,
  requestGitService,
  requestMapService,
} from "./request-scope.js";

/**
 * Build the note service for an already-resolved map-scoped request.
 * Ownership always comes from the request scope, never from a body field.
 */
export function noteServiceForRequest(req: FastifyRequest, dirKey: string): NoteService {
  const mapScope = mapScopeOf(req);
  const scope: NoteScope = {
    userId: mapScope?.userId ?? dirKey,
    mapId: mapScope?.mapId ?? null,
  };
  const dataDir = requestDataDir(req);
  const store = new NoteStore(dataDir, dirKey, scope);
  return new NoteService({
    mapService: requestMapService(req),
    gitService: requestGitService(req),
    store,
    assets: new NoteAssets({ dataDir, dirKey, scope }),
    dirKey,
    mapDir: store.mapDir,
    scope,
    canWrite: mapScope?.entry ? mapScope.entry.status === "active" : true,
  });
}
