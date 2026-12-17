import i18n from "../i18n/index.js";

/**
 * Format a timestamp as a relative time string for display in chat bubbles.
 *
 * Rules:
 *   - < 1 minute: empty string (don't show)
 *   - 1–59 minutes: localized "X minutes ago"
 *   - 1–23 hours:  localized "X hours ago"
 *   - >= 24 hours: localized absolute date
 */
export function formatRelativeTime(isoStr: string): string {
  const now = Date.now();
  const ts = new Date(isoStr).getTime();
  const diffMs = now - ts;
  const diffMin = Math.floor(diffMs / 60000);
  const diffHour = Math.floor(diffMs / 3600000);

  if (diffMin < 1) return "";
  if (diffMin < 60) return i18n.t("time.minutesAgo", { count: diffMin });
  if (diffHour < 24) return i18n.t("time.hoursAgo", { count: diffHour });

  const d = new Date(ts);
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hour = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return i18n.t("time.absoluteFormat", { month, day, time: `${hour}:${min}` });
}

/**
 * Return true when two adjacent messages are far enough apart that a time
 * separator line should be shown between them.
 *
 * Threshold: > 5 minutes gap.
 */
export function shouldShowTimeSeparator(prevTs: string, currTs: string): boolean {
  const prev = new Date(prevTs).getTime();
  const curr = new Date(currTs).getTime();
  return curr - prev > 5 * 60 * 1000;
}

/**
 * Format a timestamp as a full date-time string for the separator line
 * between messages (localized).
 */
export function formatSeparatorTime(isoStr: string): string {
  const d = new Date(isoStr);
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hour = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return i18n.t("time.separatorFormat", { month, day, time: `${hour}:${min}` });
}
