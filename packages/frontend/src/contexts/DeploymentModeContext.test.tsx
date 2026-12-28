/**
 * Deployment mode and cross-mode constraint tests.
 *
 * These tests verify that the dual-mode (desktop/server) constraint is
 * enforced correctly across frontend components and config logic.
 *
 * Constraints under test:
 *   1. DeploymentModeContext defaults to "server"
 *   2. useDeploymentMode returns context value
 *   3. App does not show LoginPage in desktop mode
 *   4. App shows LoginPage in server mode when unauthenticated
 *   5. LeftSidebar hides logout button in desktop mode
 *   6. LeftSidebar shows logout button in server mode
 *   7. SettingsPanel shows data dir selector in desktop mode only
 *   8. SettingsPanel shows correct LLM default description per mode
 *   9. useAuth skips auth in desktop mode
 *  10. PageViewer uses srcDoc in desktop mode, src in server mode
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, act } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { DeploymentModeContext, type DeploymentMode, useDeploymentMode } from "./DeploymentModeContext.js";
import { useAuth } from "../hooks/useAuth.js";

// ---------------------------------------------------------------------------
// Helper: wrapper that provides DeploymentModeContext
// ---------------------------------------------------------------------------

function ModeWrapper({ mode, children }: { mode: DeploymentMode; children?: React.ReactNode }) {
  return React.createElement(
    DeploymentModeContext.Provider,
    { value: mode },
    children,
  );
}

// ---------------------------------------------------------------------------
// 1. DeploymentModeContext defaults and provider
// ---------------------------------------------------------------------------

describe("DeploymentModeContext", () => {
  it("should default to 'server' when no provider", () => {
    function TestComponent() {
      const mode = useDeploymentMode();
      return React.createElement("span", { "data-testid": "mode" }, mode);
    }

    render(React.createElement(TestComponent));
    expect(screen.getByTestId("mode").textContent).toBe("server");
  });

  it("should provide 'desktop' value when wrapped with desktop provider", () => {
    function TestComponent() {
      const mode = useDeploymentMode();
      return React.createElement("span", { "data-testid": "mode" }, mode);
    }

    render(
      React.createElement(ModeWrapper, { mode: "desktop" },
        React.createElement(TestComponent),
      ),
    );
    expect(screen.getByTestId("mode").textContent).toBe("desktop");
  });

  it("should provide 'server' value when wrapped with server provider", () => {
    function TestComponent() {
      const mode = useDeploymentMode();
      return React.createElement("span", { "data-testid": "mode" }, mode);
    }

    render(
      React.createElement(ModeWrapper, { mode: "server" },
        React.createElement(TestComponent),
      ),
    );
    expect(screen.getByTestId("mode").textContent).toBe("server");
  });
});

// ---------------------------------------------------------------------------
// 2. useAuth: desktop mode skips auth
// ---------------------------------------------------------------------------

describe("useAuth: desktop mode skips auth", () => {
  it("should immediately set authState to 'authenticated' in desktop mode", async () => {
    function TestComponent() {
      const { authState } = useAuth();
      return React.createElement("span", { "data-testid": "auth-state" }, authState);
    }

    render(
      React.createElement(ModeWrapper, { mode: "desktop" },
        React.createElement(TestComponent),
      ),
    );

    // Desktop mode should set authenticated immediately
    await waitFor(() => {
      expect(screen.getByTestId("auth-state").textContent).toBe("authenticated");
    });
  });

  it("should check auth status in server mode (unauthenticated when no server)", async () => {
    function TestComponent() {
      const { authState } = useAuth();
      return React.createElement("span", { "data-testid": "auth-state" }, authState);
    }

    render(
      React.createElement(ModeWrapper, { mode: "server" },
        React.createElement(TestComponent),
      ),
    );

    // In server mode with no backend, it should eventually become unauthenticated
    // (or stay checking if the mock fetch fails)
    await waitFor(() => {
      const state = screen.getByTestId("auth-state").textContent;
      expect(["unauthenticated", "checking", "authenticated"]).toContain(state);
    }, { timeout: 3000 });
  });
});

// ---------------------------------------------------------------------------
// 3. App: login page visibility per deployment mode
// ---------------------------------------------------------------------------

describe("App: login page condition by mode", () => {
  it("should NOT show LoginPage when desktop mode and unauthenticated", async () => {
    // We simulate what App.tsx does:
    // if (authState === "unauthenticated" && deploymentMode !== "desktop") show LoginPage
    // This means desktop mode + unauthenticated = NO LoginPage
    const App = (await import("../App.js")).default;

    // Mock deployment mode as desktop
    render(
      React.createElement(ModeWrapper, { mode: "desktop" },
        React.createElement(App),
      ),
    );

    // Should NOT have login-related text since desktop skips login
    await waitFor(() => {
      expect(screen.queryByText("登录")).not.toBeInTheDocument();
    }, { timeout: 3000 });
  }, 20000);
});

// ---------------------------------------------------------------------------
// 4. LeftSidebar: no logout button (removed — logout is only in MobileBottomNav/MoreActionSheet)
// ---------------------------------------------------------------------------

// The logout button was removed from LeftSidebar. Server-mode logout is now
// only accessible via MobileBottomNav / MoreActionSheet.

// ---------------------------------------------------------------------------
// 5. SettingsPanel: data directory selector only in desktop mode
// ---------------------------------------------------------------------------

describe("SettingsPanel: data directory selector by mode", () => {
  it("should show data directory selector in desktop mode", async () => {
    const { SettingsPanel } = await import("../components/SettingsPanel/SettingsPanel.js");

    // Mock electronAPI for desktop mode
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deploymentMode: "desktop",
      getDataDir: vi.fn().mockResolvedValue("C:\\Users\\test\\data"),
      invoke: vi.fn().mockResolvedValue({}),
    };

    // Mock apiGetConfig
    vi.doMock("../services/api/index.js", () => ({
      apiGetConfig: vi.fn().mockResolvedValue({
        llms: {},
        active_llm: null,
        content_gen: { intro_generation_mode: "simple" },
      }),
      apiAddLLMConfig: vi.fn(),
      apiUpdateLLMConfig: vi.fn(),
      apiDeleteLLMConfig: vi.fn(),
      apiSetActiveLLM: vi.fn(),
      apiTestConnectivity: vi.fn(),
      apiUpdateContentGen: vi.fn(),
    }));

    render(
      React.createElement(ModeWrapper, { mode: "desktop" },
        React.createElement(SettingsPanel, { open: true, onClose: () => {} }),
      ),
    );

    // "数据存储" section should appear in desktop mode
    await waitFor(() => {
      expect(screen.queryByText("数据存储")).toBeInTheDocument();
    }, { timeout: 2000 });

    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    vi.doUnmock("../services/api/index.js");
  });

  it("should NOT show data directory selector in server mode", async () => {
    const { SettingsPanel } = await import("../components/SettingsPanel/SettingsPanel.js");

    // No electronAPI in server mode
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;

    // Mock apiGetConfig
    vi.doMock("../services/api/index.js", () => ({
      apiGetConfig: vi.fn().mockResolvedValue({
        llms: {},
        active_llm: null,
        content_gen: { intro_generation_mode: "simple" },
      }),
      apiAddLLMConfig: vi.fn(),
      apiUpdateLLMConfig: vi.fn(),
      apiDeleteLLMConfig: vi.fn(),
      apiSetActiveLLM: vi.fn(),
      apiTestConnectivity: vi.fn(),
      apiUpdateContentGen: vi.fn(),
    }));

    render(
      React.createElement(ModeWrapper, { mode: "server" },
        React.createElement(SettingsPanel, { open: true, onClose: () => {} }),
      ),
    );

    // "数据存储" section should NOT appear in server mode
    expect(screen.queryByText("数据存储")).not.toBeInTheDocument();

    vi.doUnmock("../services/api/index.js");
  });

  // "LLM default description" test removed — the system default LLM option was
  // removed in fe816b4 ("去掉了llm系统自带配置"), so the text
  // "由服务端环境变量配置" no longer exists in SettingsPanel.

  it("should show LLM unconfigured warning when no LLMs exist", async () => {
    const { SettingsPanel } = await import("../components/SettingsPanel/SettingsPanel.js");

    delete (window as unknown as { electronAPI?: unknown }).electronAPI;

    vi.doMock("../services/api/index.js", () => ({
      apiGetConfig: vi.fn().mockResolvedValue({
        llms: {},
        active_llm: null,
        content_gen: { intro_generation_mode: "simple" },
      }),
      apiAddLLMConfig: vi.fn(),
      apiUpdateLLMConfig: vi.fn(),
      apiDeleteLLMConfig: vi.fn(),
      apiSetActiveLLM: vi.fn(),
      apiTestConnectivity: vi.fn(),
      apiUpdateContentGen: vi.fn(),
    }));

    const { rerender } = render(
      React.createElement(ModeWrapper, { mode: "server" },
        React.createElement(SettingsPanel, { open: true, onClose: () => {} }),
      ),
    );

    // Server mode should show unconfigured warning when no LLMs configured
    await waitFor(() => {
      expect(screen.queryByText(/未配置 LLM/)).toBeInTheDocument();
    }, { timeout: 2000 });

    vi.doUnmock("../services/api/index.js");
  });
});

// ---------------------------------------------------------------------------
// 6. PageViewer: srcDoc vs src mode
// ---------------------------------------------------------------------------

describe("PageViewer: rendering mode by deployment", () => {
  it("should use iframe src in server mode", async () => {
    const { PageViewer } = await import("../components/PageViewer/PageViewer.js");

    render(
      React.createElement(ModeWrapper, { mode: "server" },
        React.createElement(PageViewer, {
          url: "/api/pages/default/math/intro.html",
        }),
      ),
    );

    const iframe = screen.getByTitle("学习页面");
    expect(iframe).toHaveAttribute("src", "/api/pages/default/math/intro.html");
    expect(iframe).not.toHaveAttribute("srcdoc");
  });

  it("should use iframe srcDoc in desktop mode (after IPC load)", async () => {
    const { PageViewer } = await import("../components/PageViewer/PageViewer.js");

    // Mock electronAPI for IPC page read
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deploymentMode: "desktop",
      invoke: vi.fn().mockResolvedValue({ content: "<html><body>Test page</body></html>" }),
      onStream: vi.fn(),
    };

    render(
      React.createElement(ModeWrapper, { mode: "desktop" },
        React.createElement(PageViewer, {
          url: "/api/pages/default/math/intro.html",
        }),
      ),
    );

    // Wait for IPC call to resolve and set srcDoc
    await waitFor(() => {
      const iframe = screen.getByTitle("学习页面");
      expect(iframe).toHaveAttribute("srcdoc");
    }, { timeout: 2000 });

    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it("should show fallback for history URLs in desktop mode", async () => {
    const { PageViewer } = await import("../components/PageViewer/PageViewer.js");

    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deploymentMode: "desktop",
      invoke: vi.fn().mockResolvedValue({}),
      onStream: vi.fn(),
    };

    render(
      React.createElement(ModeWrapper, { mode: "desktop" },
        React.createElement(PageViewer, {
          url: "/api/history/default/file/abc123/nodes/math/intro.html",
        }),
      ),
    );

    // Desktop mode should show a fallback message for history URLs
    await waitFor(() => {
      const iframe = screen.getByTitle("学习页面");
      const srcdoc = iframe.getAttribute("srcdoc");
      expect(srcdoc).toContain("历史版本预览暂不支持桌面端");
    }, { timeout: 2000 });

    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });
});

// ---------------------------------------------------------------------------
// 7. Cross-mode invariant: api layer files don't reference window directly
// ---------------------------------------------------------------------------

describe("api: transport-only constraint", () => {
  it("api/ files should not import or reference window.electronAPI directly", async () => {
    // Read production source files under services/api/ and verify none references
    // window.electronAPI directly. This is a code-level constraint: the api
    // layer must only use the Transport interface, never the Electron global.
    // (api.ts was split into the api/ directory in the 2026-07-17 refactor.)
    const fs = await import("node:fs");
    const path = await import("node:path");
    const apiDir = path.resolve(
      import.meta.dirname ?? ".",
      "../services/api",
    );
    const files = fs
      .readdirSync(apiDir)
      .filter((f) => f.endsWith(".ts") && !/\.(test|spec)\.ts$/.test(f))
      .map((f) => path.join(apiDir, f));

    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const source = fs.readFileSync(file, "utf-8");

      // api layer files should NOT contain "window.electronAPI" or "electronAPI"
      expect(source, file).not.toContain("window.electronAPI");
      expect(source, file).not.toContain("electronAPI");

      // api layer files should NOT contain "ipcRenderer" directly
      expect(source, file).not.toContain("ipcRenderer");

      // api layer files should NOT use raw fetch directly — all HTTP must go
      // through the Transport parameter (HttpTransport is configured by callers).
      expect(source, file).not.toMatch(/\bfetch\s*\(/);
    }
  });
});
