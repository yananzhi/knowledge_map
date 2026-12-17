import type { Transport } from "../transport.js";
import { HttpTransport } from "../http-transport.js";

// ---------------------------------------------------------------------------
// Default transport singleton — lazily initialized to HttpTransport
// ---------------------------------------------------------------------------

let _defaultTransport: Transport | null = null;
let _defaultBaseUrl = "";

export function setDefaultTransport(transport: Transport, baseUrl?: string): void {
  _defaultTransport = transport;
  _defaultBaseUrl = baseUrl ?? "";
}

/**
 * Get the default transport (lazily initialized).
 *
 * In desktop mode, setDefaultTransport() is called during app startup with an
 * HttpTransport instance. In server mode (browser), this creates a default
 * HttpTransport lazily. HttpTransport is imported statically — no require()
 * call that would break in ESM/browser environments.
 */
export function defaultTransport(): Transport {
  if (!_defaultTransport) {
    _defaultTransport = new HttpTransport();
  }
  return _defaultTransport;
}

/**
 * Get the base URL for the current transport (e.g. "http://localhost:3001" in desktop mode).
 * Used by components that need to construct absolute URLs (e.g. iframe src for manual pages).
 * Returns empty string in server mode (relative URLs work via browser origin).
 */
export function getDefaultBaseUrl(): string {
  return _defaultBaseUrl;
}
