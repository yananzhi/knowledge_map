/**
 * DeviceContext tests — mobile vs desktop detection.
 *
 * Tests verify the OR logic in detectDevice() and DeviceProvider:
 *   - matchMedia("(max-width: 767px)").matches  OR  UA regex → "mobile"
 *   - neither → "desktop"
 * Plus dynamic updates via matchMedia change events and hook outputs.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import {
  DeviceContext,
  DeviceProvider,
  detectDevice,
  useIsMobile,
  useDevice,
  type DeviceType,
} from "./DeviceContext.js";

// ---------------------------------------------------------------------------
// Helpers: matchMedia mock with change-event support
// ---------------------------------------------------------------------------

/** Tracks listeners so tests can fire change events manually. */
function createMatchMediaMock(initialMatches: boolean) {
  const listeners = new Set<(e: MediaQueryListEvent) => void>();

  const addEventListener = vi.fn((type: string, handler: (e: MediaQueryListEvent) => void) => {
    if (type === "change") listeners.add(handler);
  });
  const removeEventListener = vi.fn((type: string, handler: (e: MediaQueryListEvent) => void) => {
    if (type === "change") listeners.delete(handler);
  });

  // Build a plain object with mutable `matches`, then cast so tsc accepts it
  // as MediaQueryList. The `as unknown as MediaQueryList` is needed because
  // the vi.fn signatures don't match MediaQueryList's overloaded addEventListener.
  const mqlBase = {
    matches: initialMatches,
    media: "(max-width: 767px)" as const,
    addEventListener,
    removeEventListener,
    addListener: vi.fn(),   // deprecated, but jsdom may call
    removeListener: vi.fn(), // deprecated
    dispatchEvent: vi.fn(),
    onchange: null as MediaQueryList["onchange"],
  };
  const mql = mqlBase as unknown as MediaQueryList;

  /** Simulate the viewport crossing the 768px threshold. */
  function fireChange(newMatches: boolean) {
    mqlBase.matches = newMatches;
    const event = new Event("change") as MediaQueryListEvent;
    Object.defineProperty(event, "matches", { value: newMatches, writable: false });
    for (const listener of listeners) {
      listener(event);
    }
  }

  return { mql, fireChange, addEventListener, removeEventListener };
}

// ---------------------------------------------------------------------------
// Test component that reads the hooks
// ---------------------------------------------------------------------------

function MobileFlagComponent() {
  const isMobile = useIsMobile();
  return React.createElement("span", { "data-testid": "is-mobile" }, String(isMobile));
}

function DeviceTypeComponent() {
  const device = useDevice();
  return React.createElement("span", { "data-testid": "device-type" }, device);
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

let originalMatchMedia: typeof window.matchMedia;
let originalUserAgent: string;

beforeEach(() => {
  originalMatchMedia = window.matchMedia;
  originalUserAgent = navigator.userAgent;
});

afterEach(() => {
  window.matchMedia = originalMatchMedia;
  Object.defineProperty(navigator, "userAgent", {
    value: originalUserAgent,
    configurable: true,
  });
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 1. detectDevice: pure function tests
// ---------------------------------------------------------------------------

describe("detectDevice", () => {
  it("viewport <= 767px should return mobile (even with desktop UA)", () => {
    const { mql } = createMatchMediaMock(true);
    window.matchMedia = vi.fn(() => mql);
    // Desktop Chrome UA — no "Mobile" keyword
    Object.defineProperty(navigator, "userAgent", {
      value:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      configurable: true,
    });

    expect(detectDevice()).toBe("mobile");
  });

  it("UA contains Mobile keyword should return mobile (even with wide viewport)", () => {
    const { mql } = createMatchMediaMock(false);
    window.matchMedia = vi.fn(() => mql);
    // iPhone UA
    Object.defineProperty(navigator, "userAgent", {
      value:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
      configurable: true,
    });

    expect(detectDevice()).toBe("mobile");
  });

  it("wide viewport and no Mobile in UA should return desktop", () => {
    const { mql } = createMatchMediaMock(false);
    window.matchMedia = vi.fn(() => mql);
    // Desktop Chrome UA
    Object.defineProperty(navigator, "userAgent", {
      value:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      configurable: true,
    });

    expect(detectDevice()).toBe("desktop");
  });

  it("iPad with wide viewport and iPad in UA should return mobile (OR logic)", () => {
    const { mql } = createMatchMediaMock(false);
    window.matchMedia = vi.fn(() => mql);
    // iPad UA — viewport wide but UA matches the regex
    Object.defineProperty(navigator, "userAgent", {
      value:
        "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0.6099.119 Mobile/15E148 Safari/604.1",
      configurable: true,
    });

    expect(detectDevice()).toBe("mobile");
  });
});

// ---------------------------------------------------------------------------
// 2. DeviceProvider: dynamic updates via matchMedia change event
// ---------------------------------------------------------------------------

describe("DeviceProvider", () => {
  it("should update when viewport crosses the 768px threshold", () => {
    const { mql, fireChange } = createMatchMediaMock(true);
    window.matchMedia = vi.fn(() => mql);
    // Desktop UA so that only matchMedia drives the result
    Object.defineProperty(navigator, "userAgent", {
      value:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      configurable: true,
    });

    render(
      React.createElement(
        DeviceProvider,
        null,
        React.createElement(MobileFlagComponent),
      ),
    );

    // Initially mobile (matchMedia matches: true)
    expect(screen.getByTestId("is-mobile").textContent).toBe("true");

    // Simulate viewport widening past 768px
    act(() => {
      fireChange(false);
    });

    expect(screen.getByTestId("is-mobile").textContent).toBe("false");

    // Simulate viewport narrowing back below 768px
    act(() => {
      fireChange(true);
    });

    expect(screen.getByTestId("is-mobile").textContent).toBe("true");
  });

  it("should cleanup matchMedia listener on unmount", () => {
    const { mql, addEventListener, removeEventListener } = createMatchMediaMock(false);
    const matchMediaSpy = vi.fn(() => mql);
    window.matchMedia = matchMediaSpy;
    Object.defineProperty(navigator, "userAgent", {
      value:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      configurable: true,
    });

    const { unmount } = render(
      React.createElement(
        DeviceProvider,
        null,
        React.createElement(MobileFlagComponent),
      ),
    );

    // addEventListener was called during mount
    expect(addEventListener).toHaveBeenCalledWith("change", expect.any(Function));

    const handlerBefore = addEventListener.mock.calls[0]?.[1];
    unmount();

    // removeEventListener was called during cleanup
    expect(removeEventListener).toHaveBeenCalledWith("change", handlerBefore);
  });
});

// ---------------------------------------------------------------------------
// 3. useIsMobile() hook
// ---------------------------------------------------------------------------

describe("useIsMobile", () => {
  it("returns true when device is mobile", () => {
    const { mql } = createMatchMediaMock(true);
    window.matchMedia = vi.fn(() => mql);
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
      configurable: true,
    });

    render(
      React.createElement(
        DeviceProvider,
        null,
        React.createElement(MobileFlagComponent),
      ),
    );

    expect(screen.getByTestId("is-mobile").textContent).toBe("true");
  });

  it("returns false when device is desktop", () => {
    const { mql } = createMatchMediaMock(false);
    window.matchMedia = vi.fn(() => mql);
    Object.defineProperty(navigator, "userAgent", {
      value:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      configurable: true,
    });

    render(
      React.createElement(
        DeviceProvider,
        null,
        React.createElement(MobileFlagComponent),
      ),
    );

    expect(screen.getByTestId("is-mobile").textContent).toBe("false");
  });
});

// ---------------------------------------------------------------------------
// 4. useDevice() hook
// ---------------------------------------------------------------------------

describe("useDevice", () => {
  it("returns 'mobile' when device is mobile", () => {
    const { mql } = createMatchMediaMock(true);
    window.matchMedia = vi.fn(() => mql);
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
      configurable: true,
    });

    render(
      React.createElement(
        DeviceProvider,
        null,
        React.createElement(DeviceTypeComponent),
      ),
    );

    expect(screen.getByTestId("device-type").textContent).toBe("mobile");
  });

  it("returns 'desktop' when device is desktop", () => {
    const { mql } = createMatchMediaMock(false);
    window.matchMedia = vi.fn(() => mql);
    Object.defineProperty(navigator, "userAgent", {
      value:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      configurable: true,
    });

    render(
      React.createElement(
        DeviceProvider,
        null,
        React.createElement(DeviceTypeComponent),
      ),
    );

    expect(screen.getByTestId("device-type").textContent).toBe("desktop");
  });
});

// ---------------------------------------------------------------------------
// 5. DeviceContext default value (no provider)
// ---------------------------------------------------------------------------

describe("DeviceContext default", () => {
  it("defaults to 'desktop' when no DeviceProvider is present", () => {
    // Without a provider, the context default is "desktop"
    render(React.createElement(DeviceTypeComponent));

    expect(screen.getByTestId("device-type").textContent).toBe("desktop");
  });
});
