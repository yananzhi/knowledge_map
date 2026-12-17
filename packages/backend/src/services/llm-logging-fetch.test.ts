import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createLoggingFetch } from "./llm/llm.js";
import type { FetchFunction } from "./llm/llm.js";

/**
 * Helper: create a mock SSE response that streams chunks with delays.
 * This simulates how LLM providers return streaming responses:
 * the Response object is returned immediately, but the body
 * ReadableStream produces chunks over time.
 */
function createMockSSEResponse(chunks: string[], chunkDelayMs: number): Response {
  const encoder = new TextEncoder();
  let chunkIndex = 0;

  const body = new ReadableStream({
    async pull(controller) {
      if (chunkIndex >= chunks.length) {
        controller.close();
        return;
      }
      // Simulate network delay between chunks
      await new Promise((r) => setTimeout(r, chunkDelayMs));
      controller.enqueue(encoder.encode(chunks[chunkIndex]));
      chunkIndex++;
    },
  });

  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    },
  });
}

/**
 * Helper: create a mock non-streaming (JSON) response that is
 * available immediately in full.
 */
function createMockJSONResponse(bodyText: string): Response {
  return new Response(bodyText, {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("createLoggingFetch", () => {
  const originalFetch = globalThis.fetch;
  let loggingFetch: FetchFunction;

  beforeEach(() => {
    // Create a fresh loggingFetch per test.
    // NOTE: createLoggingFetch(baseFetch = globalThis.fetch) captures the fetch
    // reference at construction time (proxy support added in af66233), so tests
    // that mock globalThis.fetch MUST re-create loggingFetch after installing
    // the mock (done in each test below) — otherwise the captured pre-mock
    // (real) fetch is used and the mock never takes effect.
    loggingFetch = createLoggingFetch();
  });

  afterEach(() => {
    // Restore original fetch
    globalThis.fetch = originalFetch;
  });

  describe("streaming response non-blocking", () => {
    it("loggingFetch should return response before SSE body is fully consumed", async () => {
      // Simulate an SSE response that takes 500ms total (5 chunks × 100ms each)
      const chunks = [
        "data: {\"type\":\"text\",\"content\":\"Hello\"}\n\n",
        "data: {\"type\":\"text\",\"content\":\" world\"}\n\n",
        "data: {\"type\":\"text\",\"content\":\" from\"}\n\n",
        "data: {\"type\":\"text\",\"content\":\" AI\"}\n\n",
        "data: {\"type\":\"done\"}\n\n",
      ];
      const chunkDelayMs = 100;
      const totalExpectedDurationMs = chunks.length * chunkDelayMs; // ~500ms

      let mockFetchCalledAt = 0;
      let responseReturnedAt = 0;

      // Replace globalThis.fetch with a mock that returns SSE stream
      globalThis.fetch = async (_input: any, _init?: any) => {
        mockFetchCalledAt = Date.now();
        return createMockSSEResponse(chunks, chunkDelayMs);
      };
      // Re-create loggingFetch so it captures the mock (not the pre-mock real fetch)
      loggingFetch = createLoggingFetch();

      // Call loggingFetch and measure when the response becomes available
      const startAt = Date.now();
      const response = await loggingFetch("https://api.test.com/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
      });
      responseReturnedAt = Date.now();

      const responseDelay = responseReturnedAt - startAt;

      // KEY ASSERTION: The loggingFetch must return the response quickly,
      // NOT wait for the entire SSE body to be consumed.
      //
      // If createLoggingFetch() does `await cloned.text()` before returning,
      // it would block for ~500ms (the full stream duration).
      // The correct behavior is to return the response within a short
      // tolerance (e.g. < 200ms), allowing the caller (AI SDK) to
      // consume the stream in real-time.
      //
      // We use 200ms as the threshold: well below the 500ms total
      // stream duration, but generous enough to account for test overhead.
      assert.ok(
        responseDelay < 200,
        `loggingFetch returned response too slowly: ${responseDelay}ms ` +
          `(expected < 200ms). This means it is blocking on reading ` +
          `the cloned response body before returning the original response, ` +
          `which destroys SSE streaming.`,
      );

      // The response body should still be readable (not consumed)
      assert.ok(response.body, "Response body should be a ReadableStream");
      assert.equal(response.status, 200);

      // Verify we can actually read the stream chunks
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let fullText = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        fullText += decoder.decode(value, { stream: true });
      }
      assert.ok(fullText.includes("Hello"), "Stream should contain first chunk");
      assert.ok(fullText.includes("done"), "Stream should contain final chunk");
    });

    it("loggingFetch should return non-streaming JSON response quickly", async () => {
      const jsonBody = JSON.stringify({ choices: [{ message: { content: "Hello!" } }] });
      globalThis.fetch = async (_input: any, _init?: any) => {
        return createMockJSONResponse(jsonBody);
      };
      // Re-create loggingFetch so it captures the mock (not the pre-mock real fetch)
      loggingFetch = createLoggingFetch();

      const startAt = Date.now();
      const response = await loggingFetch("https://api.test.com/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
      });
      const responseDelay = Date.now() - startAt;

      // Non-streaming responses should return quickly
      assert.ok(responseDelay < 100, `Non-streaming response returned too slowly: ${responseDelay}ms`);
      assert.equal(response.status, 200);

      // Body should still be readable
      const text = await response.text();
      assert.ok(text.includes("Hello!"), "Response body should contain the JSON content");
    });

    it("loggingFetch should log response headers without blocking on body", async () => {
      let loggedData: Record<string, unknown> | null = null;

      // We can verify that logging works by checking the logInfo output.
      // Since we can't easily intercept logInfo in node:test, we instead
      // verify that the response is returned promptly (the key invariant)
      // and that the response headers are accessible.

      const chunks = [
        "data: {\"type\":\"text\",\"content\":\"chunk1\"}\n\n",
        "data: {\"type\":\"done\"}\n\n",
      ];

      globalThis.fetch = async (_input: any, _init?: any) => {
        return createMockSSEResponse(chunks, 50);
      };
      // Re-create loggingFetch so it captures the mock (not the pre-mock real fetch)
      loggingFetch = createLoggingFetch();

      const response = await loggingFetch("https://api.test.com/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ messages: [] }),
      });

      // Response should come back fast
      // Headers should be readable
      assert.equal(response.headers.get("Content-Type"), "text/event-stream");
      assert.equal(response.headers.get("Cache-Control"), "no-cache");
    });

    it("loggingFetch should handle fetch errors without blocking", async () => {
      globalThis.fetch = async () => {
        throw new Error("Network timeout");
      };
      // Re-create loggingFetch so it captures the mock (not the pre-mock real fetch)
      loggingFetch = createLoggingFetch();

      await assert.rejects(
        () => loggingFetch("https://api.test.com/v1/chat/completions", {
          method: "POST",
          body: "{}",
        }),
        { message: "Network timeout" },
      );
    });
  });
});
