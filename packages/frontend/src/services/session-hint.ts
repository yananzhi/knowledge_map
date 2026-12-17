/**
 * Chat-session handoff hint (`?session=<id>`).
 *
 * A page that pushes content into a *new* chat session (the Debug page's
 * self-check runner is the first user) cannot rely on the backend's
 * `active_session_id` alone:
 *   1. the chat panel restores the browser's last-viewed session from
 *      localStorage on mount and re-activates it;
 *   2. the cross-device view-state restore follows the backend pointer, so a
 *      competing tab's push can drag the page somewhere else.
 * An explicit handoff outranks both for that page load; the backend keeps the
 * pointer itself in sync on its side (see routes/selfcheck-routes.ts).
 */

export const SESSION_HINT_PARAM = "session";

/** Page-level handoff memory: read once per page load, survives the URL cleanup
 *  below (undefined = not read yet, null = this page load had no handoff). */
let handoffId: string | null | undefined;

/** Read the handoff session id from a query string (defaults to the live URL). */
export function readSessionHint(search: string = window.location.search): string | null {
  const raw = new URLSearchParams(search).get(SESSION_HINT_PARAM);
  const trimmed = raw?.trim();
  return trimmed ? trimmed : null;
}

/** The session this page load was explicitly handed off to (stable after the
 *  first call — clearing the URL param must not erase the intent). */
export function sessionHandoffId(): string | null {
  if (handoffId === undefined) handoffId = readSessionHint();
  return handoffId;
}

/**
 * Decide which session the chat panel should open on mount.
 * An explicit URL handoff always wins over the browser's last-session memory:
 * the handoff is a deliberate one-shot action, the memory is a convenience.
 */
export function resolveInitialSession(hints: {
  urlHint: string | null;
  localStorageHint: string | null;
}): string | null {
  return hints.urlHint ?? hints.localStorageHint;
}

/**
 * May the cross-device view-state restore switch this page to `remoteSessionId`?
 *
 * Normally the backend pointer wins (user decision 2026-09-23: every browser
 * follows the latest pointer). But a page opened with an explicit handoff is
 * there *for that session* — if a stale pointer (another tab's LWW push) points
 * elsewhere, following it would silently drop the user somewhere else.
 */
export function shouldApplyRemoteSession(remoteSessionId: string): boolean {
  const handoff = sessionHandoffId();
  return handoff === null || handoff === remoteSessionId;
}

/** Test hook: forget the page-level handoff (simulates a fresh page load). */
export function _resetSessionHandoff(): void {
  handoffId = undefined;
}

/**
 * Drop the handoff param from the current URL, keeping every other param
 * (server mode carries `?user=`, Electron mode may add its own).
 * Only clears it while it still points at `sessionId`, so a handoff issued
 * later in the same tab is never swallowed by a stale cleanup.
 */
export function clearSessionHint(sessionId: string): void {
  const live = readSessionHint();
  if (live !== sessionId) return;
  // Latch the intent into the page-level memory *before* erasing the URL, so a
  // consumer asking afterwards still sees it (order-independent).
  if (handoffId === undefined) handoffId = live;
  const url = new URL(window.location.href);
  url.searchParams.delete(SESSION_HINT_PARAM);
  window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
}

/**
 * Build the href that opens the main UI with `sessionId` handed off.
 * Keeps the `user` param (server-mode multi-user) and drops the debug token so
 * the app URL stays clean.
 */
export function buildSessionHintHref(sessionId: string, baseHref: string = window.location.href): string {
  const url = new URL(baseHref);
  url.pathname = "/";
  url.searchParams.delete("token");
  url.searchParams.set(SESSION_HINT_PARAM, sessionId);
  return `${url.pathname}${url.search}`;
}
