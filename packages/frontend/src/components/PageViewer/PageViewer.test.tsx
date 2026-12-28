import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, waitFor } from "@testing-library/react";
import { PageViewer } from "./PageViewer";

// Mock DeploymentModeContext — individual tests override via vi.mock
const mockUseDeploymentMode = vi.fn(() => "server");
vi.mock("../../contexts/DeploymentModeContext.js", () => ({
  useDeploymentMode: () => mockUseDeploymentMode(),
}));

// Mock api.ts — setDefaultTransport / getDefaultBaseUrl
const mockGetDefaultBaseUrl = vi.fn(() => "");
vi.mock("../../services/api/index.js", () => ({
  getDefaultBaseUrl: () => mockGetDefaultBaseUrl(),
  setDefaultTransport: vi.fn(),
}));

describe("PageViewer postMessage handling", () => {
  let container: HTMLElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    document.body.removeChild(container);
    vi.restoreAllMocks();
  });

  it("calls onSubmitAnswers when receiving 'evaluate_answers' action", () => {
    const onSubmitAnswers = vi.fn();
    render(<PageViewer url="/test" onSubmitAnswers={onSubmitAnswers} />, { container });

    const payload = { answers: { Q1: "B" }, nodeId: "math-quiz", htmlFile: "quiz.html" };

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { action: "evaluate_answers", payload },
          origin: window.location.origin,
        }),
      );
    });

    expect(onSubmitAnswers).toHaveBeenCalledWith(payload);
  });

  it("calls onSubmitAnswers when receiving 'submit_answers' action (backward compat)", () => {
    const onSubmitAnswers = vi.fn();
    render(<PageViewer url="/test" onSubmitAnswers={onSubmitAnswers} />, { container });

    const payload = { answers: { Q1: "B" }, nodeId: "math-quiz", htmlFile: "quiz.html" };

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { action: "submit_answers", payload },
          origin: window.location.origin,
        }),
      );
    });

    expect(onSubmitAnswers).toHaveBeenCalledWith(payload);
  });

  it("ignores messages from untrusted origins for unknown action types", () => {
    const onSubmitAnswers = vi.fn();
    render(<PageViewer url="/test" onSubmitAnswers={onSubmitAnswers} />, { container });

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { action: "unknown_action", payload: {} },
          origin: "https://evil.com",
        }),
      );
    });

    expect(onSubmitAnswers).not.toHaveBeenCalled();
  });

  it("ignores unknown action types", () => {
    const onSubmitAnswers = vi.fn();
    render(<PageViewer url="/test" onSubmitAnswers={onSubmitAnswers} />, { container });

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { action: "unknown_action", payload: {} },
          origin: window.location.origin,
        }),
      );
    });

    expect(onSubmitAnswers).not.toHaveBeenCalled();
  });

  it("calls onNavigateBack when receiving 'navigate_back' action", () => {
    const onNavigateBack = vi.fn();
    render(<PageViewer url="/test" onNavigateBack={onNavigateBack} />, { container });

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { action: "navigate_back", payload: {} },
          origin: window.location.origin,
        }),
      );
    });

    expect(onNavigateBack).toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // Cross-origin tests — known actions accepted from any origin
  // (fixes Electron desktop mode bug where srcdoc iframe has origin "null")
  // ---------------------------------------------------------------------------

  it("accepts navigate_back from cross-origin iframe (Electron srcdoc)", () => {
    const onNavigateBack = vi.fn();
    render(<PageViewer url="/test" onNavigateBack={onNavigateBack} />, { container });

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { action: "navigate_back", payload: {} },
          origin: "null", // srcdoc iframe origin in Electron
        }),
      );
    });

    expect(onNavigateBack).toHaveBeenCalled();
  });

  it("accepts submit_answers from cross-origin iframe (Electron srcdoc)", () => {
    const onSubmitAnswers = vi.fn();
    render(<PageViewer url="/test" onSubmitAnswers={onSubmitAnswers} />, { container });

    const payload = { answers: { Q1: "B" }, nodeId: "math-quiz", htmlFile: "quiz.html" };

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { action: "submit_answers", payload },
          origin: "null", // srcdoc iframe origin in Electron
        }),
      );
    });

    expect(onSubmitAnswers).toHaveBeenCalledWith(payload);
  });

  it("accepts evaluate_answers from cross-origin iframe (Electron srcdoc)", () => {
    const onSubmitAnswers = vi.fn();
    render(<PageViewer url="/test" onSubmitAnswers={onSubmitAnswers} />, { container });

    const payload = { answers: { Q1: "B" }, nodeId: "math-quiz", htmlFile: "quiz.html" };

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { action: "evaluate_answers", payload },
          origin: "null", // srcdoc iframe origin in Electron
        }),
      );
    });

    expect(onSubmitAnswers).toHaveBeenCalledWith(payload);
  });

  it("accepts open_help_page from cross-origin iframe", () => {
    const onOpenHelpPage = vi.fn();
    render(<PageViewer url="/test" onOpenHelpPage={onOpenHelpPage} />, { container });

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { action: "open_help_page", payload: { page: "quick-start" } },
          origin: "http://localhost:3001", // cross-origin HTTP server
        }),
      );
    });

    expect(onOpenHelpPage).toHaveBeenCalledWith("quick-start");
  });

  it("只处理来自自己 iframe 的消息（多标签保活时互不串台）", () => {
    const onSubmitAnswers = vi.fn();
    render(<PageViewer url="/test" onSubmitAnswers={onSubmitAnswers} />, { container });
    const ownIframe = container.querySelector("iframe")!;
    const otherIframe = container.appendChild(document.createElement("iframe"));
    const payload = { answers: { Q1: "B" }, nodeId: "math-quiz", htmlFile: "quiz.html" };
    const dispatchFrom = (source: Window | null) => {
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { action: "submit_answers", payload },
            origin: window.location.origin,
            source,
          }),
        );
      });
    };

    dispatchFrom(otherIframe.contentWindow);
    expect(onSubmitAnswers).not.toHaveBeenCalled();

    dispatchFrom(ownIframe.contentWindow);
    expect(onSubmitAnswers).toHaveBeenCalledWith(payload);
  });

  it("rejects unknown actions from cross-origin iframe", () => {
    const onSubmitAnswers = vi.fn();
    const onNavigateBack = vi.fn();
    render(
      <PageViewer
        url="/test"
        onSubmitAnswers={onSubmitAnswers}
        onNavigateBack={onNavigateBack}
      />,
      { container },
    );

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { action: "malicious_action", payload: {} },
          origin: "https://evil.com",
        }),
      );
    });

    expect(onSubmitAnswers).not.toHaveBeenCalled();
    expect(onNavigateBack).not.toHaveBeenCalled();
  });
});

describe("PageViewer refresh button", () => {
  let container: HTMLElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    document.body.removeChild(container);
    vi.restoreAllMocks();
  });

  it("shows refresh button when needsRefresh is true", () => {
    const onRefresh = vi.fn();
    const { container: rendered } = render(
      <PageViewer url="/test" needsRefresh={true} onRefresh={onRefresh} />,
      { container },
    );

    const button = rendered.querySelector("button[title='页面内容有更新，点击刷新']");
    expect(button).not.toBeNull();
    expect(button?.textContent).toContain("刷新页面");
  });

  it("does not show refresh button when needsRefresh is false or absent", () => {
    const { container: rendered1 } = render(
      <PageViewer url="/test" needsRefresh={false} />,
      { container },
    );
    expect(rendered1.querySelector("button[title='页面内容有更新，点击刷新']")).toBeNull();

    const { container: rendered2 } = render(
      <PageViewer url="/test" />,
      { container },
    );
    expect(rendered2.querySelector("button[title='页面内容有更新，点击刷新']")).toBeNull();
  });

  it("calls onRefresh when refresh button is clicked", () => {
    const onRefresh = vi.fn();
    const { container: rendered } = render(
      <PageViewer url="/test" needsRefresh={true} onRefresh={onRefresh} />,
      { container },
    );

    const button = rendered.querySelector("button[title='页面内容有更新，点击刷新']") as HTMLButtonElement | null;
    button?.click();

    expect(onRefresh).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// Desktop mode tests — page loading behavior
// ---------------------------------------------------------------------------

describe("PageViewer desktop mode", () => {
  let container: HTMLElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    mockUseDeploymentMode.mockReturnValue("desktop");
    mockGetDefaultBaseUrl.mockReturnValue("http://localhost:3001");
  });

  afterEach(() => {
    document.body.removeChild(container);
    vi.restoreAllMocks();
    // Clean up window.electronAPI
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  for (const source of ["http", "ipc"] as const) {
    it(`resolves local and legacy formula resources against the actual backend port (${source})`, async () => {
      mockGetDefaultBaseUrl.mockReturnValue("http://127.0.0.1:4567");
      const html = '<html><head><script src="/api/page-assets/katex/0.16.11/katex.min.js"></script><script src="https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js"></script></head><body>formula</body></html>';
      vi.stubGlobal("fetch", vi.fn(async () => new Response(html)));
      if (source === "ipc") {
        Object.defineProperty(window, "electronAPI", { configurable: true, value: { invoke: vi.fn(async () => ({ content: html })) } });
      }
      const rendered = render(<PageViewer url="/api/pages/default/math-intro/math-intro.html" />);
      await waitFor(() => {
        const srcdoc = rendered.container.querySelector("iframe")?.getAttribute("srcdoc") ?? "";
        expect(srcdoc).toContain("http://127.0.0.1:4567/api/page-assets/katex/0.16.11/katex.min.js");
        expect(srcdoc).toContain("http://127.0.0.1:4567/api/page-assets/mathjax/3.2.2/tex-mml-chtml.js");
        expect(srcdoc).not.toContain("cdn.jsdelivr.net");
      });
    });
  }

  it("when page:read IPC fails (no handler), PageViewer falls back to HTTP fetch instead of showing blank", async () => {
    // Simulate the real bug: electronAPI.invoke exists but "page:read" has no
    // registered handler, so ipcRenderer.invoke rejects with an error.
    const mockInvoke = vi.fn((channel: string) => {
      if (channel === "page:read") {
        return Promise.reject(new Error("No handler registered for 'page:read'"));
      }
      return Promise.resolve(null);
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      invoke: mockInvoke,
      deploymentMode: "desktop",
    };

    // Mock fetch to serve HTML content via HTTP (the fallback we want)
    const htmlContent = "<html><body>分数介绍页面</body></html>";
    const mockFetch = vi.fn(() =>
      Promise.resolve(new Response(htmlContent, { status: 200, headers: { "Content-Type": "text/html" } })),
    );
    vi.stubGlobal("fetch", mockFetch);

    const pageUrl = "/api/pages/default/math-fraction-intro/math-fraction-intro.html";

    render(<PageViewer url={pageUrl} />, { container });

    // IPC invoke should have been called
    expect(mockInvoke).toHaveBeenCalledWith("page:read", expect.objectContaining({
      userId: "default",
      nodeId: "math-fraction-intro",
      fileName: "math-fraction-intro.html",
    }));

    // After IPC fails, PageViewer should fall back to HTTP fetch
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        `http://localhost:3001${pageUrl}`,
      );
    });
  });

  it("when page:read IPC succeeds, uses IPC content (srcDoc) instead of HTTP", async () => {
    const htmlContent = "<html><body>IPC loaded page</body></html>";
    const mockInvoke = vi.fn((channel: string) => {
      if (channel === "page:read") {
        return Promise.resolve({ content: htmlContent });
      }
      return Promise.resolve(null);
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      invoke: mockInvoke,
      deploymentMode: "desktop",
    };

    const mockFetch = vi.fn(() =>
      Promise.resolve(new Response("should not be called", { status: 200 })),
    );
    vi.stubGlobal("fetch", mockFetch);

    const pageUrl = "/api/pages/default/math-fraction-intro/math-fraction-intro.html";

    const { container: rendered } = render(<PageViewer url={pageUrl} />, { container });

    // Wait for IPC response to be processed
    await waitFor(() => {
      const iframe = rendered.querySelector("iframe");
      const srcdoc = iframe?.getAttribute("srcdoc") ?? "";
      expect(srcdoc).toContain("<html><body>IPC loaded page");
      expect(srcdoc).toContain("</body></html>");
      expect(srcdoc).toContain("data-kw-selection-bridge");
    });

    // Should NOT have called HTTP fetch — IPC succeeded
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
