import { afterEach, vi } from "vitest";
import { configure } from "@testing-library/dom";
import i18n from "./src/i18n/index.js";
import zhCN from "./src/i18n/zh-CN.json";
import { resetAppDialogQueue } from "./src/components/AppDialog/app-dialog.js";

afterEach(() => {
  resetAppDialogQueue();
});

// Ensure i18n is initialized for tests (use synchronous init with resources inline)
i18n.init({
  lng: "zh-CN",
  fallbackLng: "zh-CN",
  resources: {
    "zh-CN": { translation: zhCN },
  },
  interpolation: { escapeValue: false },
  returnNull: false,
});

// jsdom does not implement Element.scrollIntoView. Components like ChatPanel
// call it on mount (messagesEndRef.current?.scrollIntoView()), which throws
// TypeError in tests, trips ErrorBoundary, and — under full-suite CPU
// contention — causes related tests (e.g. DeploymentModeContext login page)
// to exceed vitest's 5s test timeout. Mock it as a no-op.
Element.prototype.scrollIntoView = vi.fn();

// Under full-suite parallel execution (especially on Node v20 + jsdom), CPU
// contention can push React state updates past testing-library's default 1000ms
// waitFor timeout, causing flaky failures in tests that don't override timeout.
// Raise the default to 3000ms so waitFor is resilient to scheduling jitter
// without each call-site having to pass { timeout: 3000 }.
configure({ asyncUtilTimeout: 3000 });

