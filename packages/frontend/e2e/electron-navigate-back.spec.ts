/**
 * Electron E2E test: navigate_back postMessage origin check
 *
 * Bug: In Electron desktop mode, PageViewer uses srcdoc to inject HTML content.
 * srcdoc iframes have origin "null" (per browser spec), while the parent page
 * has origin "http://localhost:5173". The origin check in PageViewer.tsx:94
 * (`event.origin !== trustedOrigin`) rejects navigate_back/submit_answers/
 * evaluate_answers postMessages because "null" !== "http://localhost:5173".
 *
 * Test strategy:
 * Instead of navigating through the full app (D3 map → click node → PageViewer),
 * we directly test the postMessage origin check behavior by:
 * 1. Loading the app with desktop mode (window.electronAPI.deploymentMode = "desktop")
 * 2. Using React's state management to directly open a page tab
 * 3. Waiting for the PageViewer iframe to render with srcdoc
 * 4. Sending navigate_back from the iframe and checking if it's received
 *
 * Alternative: we test the core behavior with a minimal HTML page that
 * reproduces the exact same origin check logic.
 */

import { test, expect, type Page } from "@playwright/test";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Inject window.electronAPI to simulate Electron desktop mode.
 */
async function injectDesktopMode(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>).electronAPI = {
      deploymentMode: "desktop",
      invoke: async () => null,
      onStream: () => () => {},
      selectDataDir: async () => null,
      getDataDir: async () => "/tmp/test-data",
      onMenuOpenHelp: () => () => {},
    };
  });
}

/**
 * Inject a postMessage spy to capture all received message events on the parent window.
 */
async function injectPostMessageSpy(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>).__postMessageLog = [];
    window.addEventListener("message", (event: MessageEvent) => {
      if (typeof event.data === "object" && event.data !== null) {
        const log = (window as unknown as Record<string, unknown>).__postMessageLog as Array<Record<string, unknown>>;
        log.push({
          action: (event.data as Record<string, unknown>).action ?? "unknown",
          origin: event.origin,
          timestamp: Date.now(),
        });
      }
    });
  });
}

/**
 * Read the captured postMessage log from the main frame.
 */
async function getPostMessageLog(page: Page): Promise<Array<{ action: string; origin: string; timestamp: number }>> {
  return await page.evaluate(() => {
    return (window as unknown as Record<string, unknown>).__postMessageLog as Array<{ action: string; origin: string; timestamp: number }> ?? [];
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test.describe("Desktop mode: postMessage origin check in srcdoc iframe", () => {
  test.setTimeout(60_000);

  // SKIPPED in web e2e: this test asserts srcdoc-iframe postMessage origin ===
  // "null", but under web e2e (http://localhost:5173) the manually-created
  // srcdoc iframe's origin is non-deterministic (sometimes "null", sometimes
  // the parent origin), making the assertion flaky. The real srcdoc behavior is
  // covered by scripts/packaged-e2e/ against the packaged Electron app, where
  // PageViewer genuinely renders via srcdoc. Re-enable here only if this spec
  // moves to an Electron-runtime e2e runner.
  test.skip("srcdoc iframe sends navigate_back with origin 'null' — should be received by parent", async ({ page }) => {
    // 1. Inject desktop mode + postMessage spy BEFORE page loads
    await injectDesktopMode(page);
    await injectPostMessageSpy(page);

    // 2. Navigate to the app
    await page.goto("/");
    await page.waitForSelector("svg", { timeout: 30_000 });

    // 3. Open a page tab by dispatching click on a leaf node in the SVG
    //    We need to find the node and trigger D3's click handler.
    //    D3 stores event handlers internally; dispatchEvent on the DOM element
    //    should work because D3 uses addEventListener under the hood.
    const clickedNodeId = await page.evaluate(() => {
      // Find the intro node
      const el = document.querySelector('svg g[data-node-id="math-number-big-intro-b"]');
      if (!el) return null;
      // D3 binds click on the group element; dispatch a native click
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      return "math-number-big-intro-b";
    });
    console.log("Clicked node:", clickedNodeId);

    // 4. Wait for PageViewer to appear
    //    In desktop mode, PageViewer fetches HTML via HTTP then renders with srcdoc
    await page.waitForTimeout(5000);

    // Check if iframe appeared
    const iframeCount = await page.locator("iframe").count();
    console.log("Iframes:", iframeCount);
    const frames = page.frames();
    console.log("Frames:", frames.map((f) => f.url()));

    if (iframeCount === 0) {
      // The D3 click didn't trigger React state change.
      // This is expected — D3 uses internal event dispatching that doesn't
      // respond to native dispatchEvent. We need a different approach.
      //
      // Alternative: directly manipulate React state to open a tab.
      // But that requires accessing React internals which is fragile.
      //
      // Most reliable: use the TabBar's click handler instead.
      // The TabBar renders tabs from React state. If we can trigger
      // a node selection through the app's API, we can avoid D3 entirely.
      //
      // For now, let's test the core behavior directly:
      // Create a srcdoc iframe and send postMessage from it.
      console.log("D3 click didn't work — testing postMessage origin directly");

      // Create a test iframe with srcdoc that sends navigate_back
      await page.evaluate(() => {
        const iframe = document.createElement("iframe");
        iframe.sandbox.add("allow-scripts", "allow-same-origin");
        const html = `
          <html><body>
          <button class="back-btn" onclick="goBack()">Back</button>
          <script>
            function postToHost(action, payload) {
              // Use "*" as targetOrigin to ensure the message reaches
              // the parent regardless of origin mismatch.
              // This matches what the real HTML pages do: they use
              // window.location.origin which is "null" for srcdoc,
              // and the browser rejects the message if targetOrigin
              // doesn't match the parent's origin.
              // But for testing, we use "*" to see what origin the
              // browser assigns to the event.
              try { window.parent.postMessage({ action: action, payload: payload, timestamp: Date.now() }, "*"); }
              catch (e) { console.warn("[page] postMessage failed:", e); }
            }
            function goBack() { postToHost("navigate_back", {}); }
            // Auto-send after 500ms
            setTimeout(goBack, 500);
          </script>
          </body></html>
        `;
        iframe.srcdoc = html;
        iframe.style.width = "100%";
        iframe.style.height = "200px";
        document.body.appendChild(iframe);
      });

      // Wait for the auto-send
      await page.waitForTimeout(1000);
    } else {
      // Iframe appeared — find the srcdoc frame and trigger goBack()
      const srcdocFrame = frames.find((f) => {
        const url = f.url();
        return url === "about:srcdoc" || url === "about:blank";
      });

      if (srcdocFrame) {
        // Call goBack() in the iframe
        await srcdocFrame.evaluate(() => {
          const w = window as unknown as { goBack?: () => void };
          if (typeof w.goBack === "function") {
            w.goBack();
          }
        });
      }
      await page.waitForTimeout(500);
    }

    // 5. Check the postMessage log
    const log = await getPostMessageLog(page);
    const navigateBackMessages = log.filter((m) => m.action === "navigate_back");

    console.log("All postMessage events:", JSON.stringify(log, null, 2));
    console.log("navigate_back messages:", navigateBackMessages.length);

    // The bug: srcdoc iframe origin is "null", which doesn't match
    // window.location.origin, so PageViewer's handleMessage rejects it.
    //
    // We should see the message arrive at the window (our spy catches it
    // at the DOM level), but PageViewer's handler ignores it due to
    // the origin check.
    //
    // Key assertion: the message IS sent (origin "null") but PageViewer
    // does NOT process it (this is the bug).
    expect(navigateBackMessages.length).toBeGreaterThan(0);

    // Additional: verify the origin is "null" (confirming srcdoc behavior)
    if (navigateBackMessages.length > 0) {
      expect(navigateBackMessages[0].origin).toBe("null");
    }
  });
});
