import type { NoteScope } from "@knowledge-world/shared";
import type { GitStateService } from "../git-state-service.js";
import type { MapService } from "../map-service.js";
import { NoteAssets } from "./note-assets.js";
import { NoteHistoryService } from "./note-history.js";
import { NoteHistoryScheduler } from "./note-history-scheduler.js";
import { NoteStore } from "./note-store.js";

export interface NoteMapRevertOptions {
  /** Data root that contains the resolved map directory key. */
  readonly dataDir: string;
  readonly dirKey: string;
  readonly scope: NoteScope;
  readonly mapService: MapService;
  readonly gitService: GitStateService;
}

/**
 * Commit every note whose current manuscript is not yet in history before a
 * whole-map revert replaces the working tree. Throws instead of letting the
 * revert destroy an unprotected note.
 */
export async function protectNoteManuscriptsBeforeRevert(options: NoteMapRevertOptions): Promise<void> {
  const map = await options.mapService.readFullMap(options.dirKey);
  const notes = Object.values(map.nodes).filter(
    (node) => node.node_type === "page:note" && typeof node.note_uid === "string",
  );
  if (notes.length === 0) return;

  const store = new NoteStore(options.dataDir, options.dirKey, options.scope);
  const assets = new NoteAssets({ dataDir: options.dataDir, dirKey: options.dirKey, scope: options.scope });
  const history = new NoteHistoryService({
    mapDir: store.mapDir,
    dirKey: options.dirKey,
    scope: options.scope,
    mapService: options.mapService,
    gitService: options.gitService,
    store,
    assets,
  });

  await options.gitService.withRepositoryWriteLock(options.dirKey, async (session) => {
    await session.ensureRepo();
    for (const node of notes) {
      if (typeof node.note_uid !== "string") continue;
      const target = { ...options.scope, nodeId: node.id, noteUid: node.note_uid };
      const body = await store.readBody(target);
      const resolved = await assets.readAssets(target, body.markdown);
      await history.protectCurrent(target, body.markdown, resolved, "整图回退前保护当前稿", session);
    }
  });
}

/** Make old preview tokens, pending revisions and scheduled note history invalid. */
export async function invalidateNoteStateAfterRevert(options: {
  readonly dataDir: string;
  readonly dirKey: string;
  readonly scope: NoteScope;
}): Promise<void> {
  const store = new NoteStore(options.dataDir, options.dirKey, options.scope);
  await store.rotateRevisionGeneration();
  await NoteHistoryScheduler.clearMap(store.mapDir);
}
