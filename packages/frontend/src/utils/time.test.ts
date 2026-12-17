import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { formatRelativeTime, shouldShowTimeSeparator, formatSeparatorTime } from "./time.js";

describe("time utilities", () => {
  // Freeze "now" at a fixed point so relative time calculations are deterministic
  const NOW_ISO = "2026-06-14T15:30:00.000Z";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_ISO));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // =========================================================================
  // formatRelativeTime
  // =========================================================================

  describe("formatRelativeTime", () => {
    it("returns empty string for messages less than 1 minute old", () => {
      expect(formatRelativeTime("2026-06-14T15:29:30.000Z")).toBe(""); // 30s ago
      expect(formatRelativeTime("2026-06-14T15:29:01.000Z")).toBe(""); // 59s ago
    });

    it("shows 'X分钟前' for 1–59 minutes ago", () => {
      expect(formatRelativeTime("2026-06-14T15:29:00.000Z")).toBe("1分钟前");
      expect(formatRelativeTime("2026-06-14T15:15:00.000Z")).toBe("15分钟前");
      expect(formatRelativeTime("2026-06-14T14:31:00.000Z")).toBe("59分钟前");
    });

    it("shows 'X小时前' for 1–23 hours ago", () => {
      expect(formatRelativeTime("2026-06-14T14:30:00.000Z")).toBe("1小时前");
      expect(formatRelativeTime("2026-06-14T10:30:00.000Z")).toBe("5小时前");
      expect(formatRelativeTime("2026-06-13T16:30:00.000Z")).toBe("23小时前");
    });

    it("shows absolute 'M/D HH:mm' for >= 24 hours ago", () => {
      // 24h exactly — previous day
      const d1 = new Date("2026-06-13T15:30:00.000Z");
      const expected1 = `${d1.getMonth() + 1}/${d1.getDate()} ${String(d1.getHours()).padStart(2, "0")}:${String(d1.getMinutes()).padStart(2, "0")}`;
      expect(formatRelativeTime("2026-06-13T15:30:00.000Z")).toBe(expected1);
      // A few days ago
      const d2 = new Date("2026-06-10T09:05:00.000Z");
      const expected2 = `${d2.getMonth() + 1}/${d2.getDate()} ${String(d2.getHours()).padStart(2, "0")}:${String(d2.getMinutes()).padStart(2, "0")}`;
      expect(formatRelativeTime("2026-06-10T09:05:00.000Z")).toBe(expected2);
    });
  });

  // =========================================================================
  // shouldShowTimeSeparator
  // =========================================================================

  describe("shouldShowTimeSeparator", () => {
    it("returns false when gap is less than 5 minutes", () => {
      expect(
        shouldShowTimeSeparator(
          "2026-06-14T15:00:00.000Z",
          "2026-06-14T15:04:59.000Z",
        ),
      ).toBe(false);
      expect(
        shouldShowTimeSeparator(
          "2026-06-14T15:00:00.000Z",
          "2026-06-14T15:01:00.000Z",
        ),
      ).toBe(false);
    });

    it("returns true when gap is more than 5 minutes", () => {
      expect(
        shouldShowTimeSeparator(
          "2026-06-14T15:00:00.000Z",
          "2026-06-14T15:05:01.000Z",
        ),
      ).toBe(true);
      expect(
        shouldShowTimeSeparator(
          "2026-06-14T15:00:00.000Z",
          "2026-06-14T16:00:00.000Z",
        ),
      ).toBe(true);
    });

    it("returns false when gap is exactly 5 minutes", () => {
      expect(
        shouldShowTimeSeparator(
          "2026-06-14T15:00:00.000Z",
          "2026-06-14T15:05:00.000Z",
        ),
      ).toBe(false);
    });
  });

  // =========================================================================
  // formatSeparatorTime
  // =========================================================================

  describe("formatSeparatorTime", () => {
    it("formats as 'M月D日 HH:mm'", () => {
      const d1 = new Date("2026-06-14T15:30:00.000Z");
      const expected1 = `${d1.getMonth() + 1}月${d1.getDate()}日 ${String(d1.getHours()).padStart(2, "0")}:${String(d1.getMinutes()).padStart(2, "0")}`;
      expect(formatSeparatorTime("2026-06-14T15:30:00.000Z")).toBe(expected1);

      const d2 = new Date("2026-01-03T09:05:00.000Z");
      const expected2 = `${d2.getMonth() + 1}月${d2.getDate()}日 ${String(d2.getHours()).padStart(2, "0")}:${String(d2.getMinutes()).padStart(2, "0")}`;
      expect(formatSeparatorTime("2026-01-03T09:05:00.000Z")).toBe(expected2);
    });
  });
});
