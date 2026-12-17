import type { Tab } from "../TabBar/TabBar.js";

/**
 * Force open note tabs to re-read their saved body after a map revert or an
 * operation undo. Existing local drafts are kept, but they must be shown as
 * pending choices instead of auto-applying to a restored identity.
 */
export function markNoteTabsForReload(tabs: readonly Tab[]): Tab[] {
  return tabs.map((tab) => (
    tab.type === "note"
      ? {
          ...tab,
          noteReloadKey: (tab.noteReloadKey ?? 0) + 1,
          noteDraftRequireConfirm: true,
        }
      : tab
  ));
}
