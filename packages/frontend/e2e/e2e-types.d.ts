/**
 * Type declarations for Playwright Electron E2E test helpers.
 */

interface PostMessageLogEntry {
  direction: "in" | "out";
  action: string;
  payload: unknown;
  origin?: string;
  timestamp: number;
}

declare global {
  // eslint-disable-next-line no-var
  var __postMessageLog: PostMessageLogEntry[] | undefined;
}

export {};
