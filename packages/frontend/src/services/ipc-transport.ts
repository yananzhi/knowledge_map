/**
 * Electron Transport — IPC implementation of the Transport interface.
 *
 * @deprecated No longer used. Desktop mode now uses HttpTransport with
 * baseUrl "http://localhost:3001" to connect to the fork'd backend HTTP
 * server. This enables LAN access at http://<PC-IP>:3001.
 *
 * Kept for reference — will be removed in a future release.
 */

import type { Transport, StreamCallbacks, SSEEventData } from "./transport.js";
import { dispatchSSEEvent } from "./transport.js";

// Type for the electronAPI exposed by preload.ts
interface ElectronAPI {
  invoke(channel: string, params?: Record<string, unknown>): Promise<unknown>;
  onStream(streamId: string, callback: (event: Record<string, unknown>) => void): () => void;
  deploymentMode: "desktop";
}

function getElectronAPI(): ElectronAPI {
  return (window as unknown as { electronAPI: ElectronAPI }).electronAPI;
}

export class ElectronTransport implements Transport {
  async request(channel: string, params: Record<string, unknown>): Promise<unknown> {
    return getElectronAPI().invoke(channel, params);
  }

  async stream(
    channel: string,
    params: Record<string, unknown>,
    callbacks: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<void> {
    const api = getElectronAPI();

    // Invoke the streaming channel — returns a streamId
    const { streamId } = await api.invoke(channel, params) as { streamId: string };

    // Subscribe to events on the stream channel
    const unsub = api.onStream(streamId, (event) => {
      dispatchSSEEvent(event as SSEEventData, callbacks);
    });

    // Handle abort signal
    if (signal) {
      const onAbort = () => {
        api.invoke("chat:abort", { streamId }).catch(() => { /* best effort */ });
        unsub();
        signal.removeEventListener("abort", onAbort);
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort);
    }
  }
}
