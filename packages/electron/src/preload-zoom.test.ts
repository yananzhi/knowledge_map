import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import Module from "node:module";

/**
 * preload.js 的 Ctrl+滚轮 缩放：在 Node 里 mock `electron` + `window` 后直接
 * require 预加载脚本，派发合成 wheel 事件，断言 webFrame 缩放行为。
 * 背景：Electron 默认不消费 Ctrl+滚轮（只有浏览器 chrome 接管），preload 在
 * 捕获阶段拦截后按 Chrome 同款档位（25%~500%）步进，与网页版缩放对齐。
 */

interface FakeWheelEventInit {
  ctrlKey?: boolean;
  deltaY?: number;
  deltaMode?: number;
}

interface FakeWheelEvent {
  readonly ctrlKey: boolean;
  readonly deltaY: number;
  readonly deltaMode: number;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

type WheelHandler = (event: FakeWheelEvent) => void;

interface FakeKeyboardEventInit {
  ctrlKey?: boolean;
  metaKey?: boolean;
  key?: string;
}

interface FakeKeyboardEvent {
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly key: string;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

type KeyboardHandler = (event: FakeKeyboardEvent) => void;

interface FakeMessageEventInit {
  data?: unknown;
  source?: unknown;
}

interface FakeMessageEvent {
  readonly data: unknown;
  readonly source: unknown;
}

type MessageHandler = (event: FakeMessageEvent) => void;

interface FakeIFrameElement {
  contentWindow: unknown;
}

interface FakeDocument {
  iframes: FakeIFrameElement[];
  querySelectorAll(selector: string): FakeIFrameElement[];
}

interface FakeWindow {
  handlers: Record<string, Array<{ handler: WheelHandler | MessageHandler | KeyboardHandler; options: unknown }>>;
  addEventListener(type: string, handler: WheelHandler | MessageHandler | KeyboardHandler, options?: unknown): void;
}

interface FakeWebFrame {
  factor: number;
  calls: number[];
  getZoomFactor(): number;
  setZoomFactor(f: number): void;
}

interface FakeContextBridge {
  exposed: Record<string, unknown>;
  exposeInMainWorld(key: string, api: unknown): void;
}

interface FakeIpcRenderer {
  invoke(): Promise<unknown>;
  on(): void;
  removeListener(): void;
}

interface PreloadHarness {
  electronMock: {
    contextBridge: FakeContextBridge;
    ipcRenderer: FakeIpcRenderer;
    webFrame: FakeWebFrame;
  };
  windowMock: FakeWindow;
  documentMock: FakeDocument;
  /** 唯一哨兵：已登记子 frame 的 contentWindow */
  subframeWindow: Record<string, never>;
  dispatchWheel(init: FakeWheelEventInit): FakeWheelEvent;
  dispatchMessage(init: FakeMessageEventInit): FakeMessageEvent;
  dispatchKeydown(init: FakeKeyboardEventInit): FakeKeyboardEvent;
}

function makeWheelEvent(init: FakeWheelEventInit): FakeWheelEvent {
  const event: FakeWheelEvent = {
    ctrlKey: init.ctrlKey ?? false,
    deltaY: init.deltaY ?? 0,
    deltaMode: init.deltaMode ?? 0,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
    stopPropagation() {
      event.propagationStopped = true;
    },
  };
  return event;
}

function makeKeyboardEvent(init: FakeKeyboardEventInit): FakeKeyboardEvent {
  const event: FakeKeyboardEvent = {
    ctrlKey: init.ctrlKey ?? false,
    metaKey: init.metaKey ?? false,
    key: init.key ?? "",
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
    stopPropagation() {
      event.propagationStopped = true;
    },
  };
  return event;
}

/**
 * 带 mock 地加载 preload.js：拦截 require("electron")。
 * 每次清 require 缓存重进，保证监听器闭包按用例隔离。
 * 调用前须已装好 globalThis.window/document（beforeEach），用例结束再恢复
 * （afterEach）——处理器在事件触发时懒查 document，不能提前删。
 */
function loadPreload(harness: Pick<PreloadHarness, "electronMock" | "windowMock" | "documentMock">): void {
  const nodeRequire = createRequire(import.meta.url);
  const preloadPath = nodeRequire.resolve("./preload.js");
  delete nodeRequire.cache[preloadPath];

  const moduleExports = Module as unknown as {
    _load(request: string, parent: unknown, isMain: boolean): unknown;
  };
  const originalLoad = moduleExports._load;
  moduleExports._load = function patchedLoad(request: string, parent: unknown, isMain: boolean): unknown {
    if (request === "electron") return harness.electronMock;
    return originalLoad.call(moduleExports, request, parent, isMain);
  };
  try {
    nodeRequire(preloadPath);
  } finally {
    moduleExports._load = originalLoad;
  }
}

let harness: PreloadHarness;
let prevWindow: unknown;
let prevDocument: unknown;

beforeEach(() => {
  const webFrame: FakeWebFrame = {
    factor: 1,
    calls: [],
    getZoomFactor() {
      return webFrame.factor;
    },
    setZoomFactor(f: number) {
      webFrame.factor = f;
      webFrame.calls.push(f);
    },
  };
  const windowMock: FakeWindow = {
    handlers: {},
    addEventListener(type: string, handler: WheelHandler | MessageHandler, options?: unknown) {
      const list = windowMock.handlers[type] ?? [];
      list.push({ handler, options });
      windowMock.handlers[type] = list;
    },
  };
  const subframeWindow: Record<string, never> = {};
  const documentMock: FakeDocument = {
    iframes: [{ contentWindow: subframeWindow }],
    querySelectorAll(selector: string) {
      assert.equal(selector, "iframe");
      return documentMock.iframes;
    },
  };
  const electronMock: PreloadHarness["electronMock"] = {
    contextBridge: {
      exposed: {},
      exposeInMainWorld(key: string, api: unknown) {
        electronMock.contextBridge.exposed[key] = api;
      },
    },
    ipcRenderer: {
      invoke: () => Promise.resolve(undefined),
      on: () => {},
      removeListener: () => {},
    },
    webFrame,
  };
  harness = {
    electronMock,
    windowMock,
    documentMock,
    subframeWindow,
    dispatchWheel(init: FakeWheelEventInit): FakeWheelEvent {
      const event = makeWheelEvent(init);
      for (const { handler } of windowMock.handlers.wheel ?? []) (handler as WheelHandler)(event);
      return event;
    },
    dispatchMessage(init: FakeMessageEventInit): FakeMessageEvent {
      const event: FakeMessageEvent = { data: init.data, source: init.source };
      for (const { handler } of windowMock.handlers.message ?? []) (handler as MessageHandler)(event);
      return event;
    },
    dispatchKeydown(init: FakeKeyboardEventInit): FakeKeyboardEvent {
      const event = makeKeyboardEvent(init);
      for (const { handler } of windowMock.handlers.keydown ?? []) (handler as KeyboardHandler)(event);
      return event;
    },
  };
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  prevWindow = globalRecord.window;
  prevDocument = globalRecord.document;
  globalRecord.window = windowMock;
  globalRecord.document = documentMock;
  loadPreload(harness);
});

afterEach(() => {
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  if (prevWindow === undefined) {
    delete globalRecord.window;
  } else {
    globalRecord.window = prevWindow;
  }
  if (prevDocument === undefined) {
    delete globalRecord.document;
  } else {
    globalRecord.document = prevDocument;
  }
});

describe("preload Ctrl+Wheel 缩放", () => {
  it("加载时在 window 上注册捕获 + 非被动 wheel 监听", () => {
    const wheel = harness.windowMock.handlers.wheel;
    assert.equal(wheel?.length, 1);
    assert.deepEqual(wheel?.[0]?.options, { passive: false, capture: true });
  });

  it("普通滚轮（无 Ctrl）原样放行：不拦截、不缩放", () => {
    const event = harness.dispatchWheel({ deltaY: 100 });
    assert.equal(event.defaultPrevented, false);
    assert.equal(event.propagationStopped, false);
    assert.deepEqual(harness.electronMock.webFrame.calls, []);
  });

  it("Ctrl+上滚一格：100% → 110%，且拦截事件（地图 d3-zoom 不叠加）", () => {
    const event = harness.dispatchWheel({ ctrlKey: true, deltaY: -100 });
    assert.equal(event.defaultPrevented, true);
    assert.equal(event.propagationStopped, true);
    assert.deepEqual(harness.electronMock.webFrame.calls, [1.1]);
  });

  it("连续 Ctrl+上滚逐档放大：110% → 125%", () => {
    harness.dispatchWheel({ ctrlKey: true, deltaY: -100 });
    harness.dispatchWheel({ ctrlKey: true, deltaY: -100 });
    assert.deepEqual(harness.electronMock.webFrame.calls, [1.1, 1.25]);
  });

  it("Ctrl+下滚：100% → 90%", () => {
    harness.dispatchWheel({ ctrlKey: true, deltaY: 120 });
    assert.deepEqual(harness.electronMock.webFrame.calls, [0.9]);
  });

  it("小增量累积：触控板 pinch 渐进达到阈值才步进", () => {
    harness.dispatchWheel({ ctrlKey: true, deltaY: -20 });
    harness.dispatchWheel({ ctrlKey: true, deltaY: -20 });
    assert.deepEqual(harness.electronMock.webFrame.calls, []);
    harness.dispatchWheel({ ctrlKey: true, deltaY: -20 });
    assert.deepEqual(harness.electronMock.webFrame.calls, [1.1]);
  });

  it("上限钳制 500%：到顶后不再放大", () => {
    harness.electronMock.webFrame.factor = 5;
    harness.dispatchWheel({ ctrlKey: true, deltaY: -100 });
    assert.equal(harness.electronMock.webFrame.factor, 5);
    assert.deepEqual(harness.electronMock.webFrame.calls, [5]);
  });

  it("下限钳制 25%：到底后不再缩小", () => {
    harness.electronMock.webFrame.factor = 0.25;
    harness.dispatchWheel({ ctrlKey: true, deltaY: 100 });
    assert.equal(harness.electronMock.webFrame.factor, 0.25);
    assert.deepEqual(harness.electronMock.webFrame.calls, [0.25]);
  });

  it("档位外起点就近归位：107% 放大到 110%、缩小到 100%", () => {
    harness.electronMock.webFrame.factor = 1.07;
    harness.dispatchWheel({ ctrlKey: true, deltaY: -100 });
    assert.deepEqual(harness.electronMock.webFrame.calls, [1.1]);

    harness.electronMock.webFrame.factor = 1.07;
    harness.electronMock.webFrame.calls.length = 0;
    harness.dispatchWheel({ ctrlKey: true, deltaY: 100 });
    assert.deepEqual(harness.electronMock.webFrame.calls, [1]);
  });

  it("deltaMode=1 按行换算：-4 行 ≈ -64px，步进一档", () => {
    harness.dispatchWheel({ ctrlKey: true, deltaY: -4, deltaMode: 1 });
    assert.deepEqual(harness.electronMock.webFrame.calls, [1.1]);
  });

  it("contextBridge 暴露不受影响", () => {
    assert.equal(typeof harness.electronMock.contextBridge.exposed.electronAPI, "object");
  });

  it("同时注册 message 中继监听", () => {
    assert.equal(harness.windowMock.handlers.message?.length, 1);
  });

  it("子 frame 中继：来源校验通过后走同一套步进（100% → 110%）", () => {
    harness.dispatchMessage({
      data: { type: "kw:ctrl-wheel-zoom", deltaY: -120, deltaMode: 0 },
      source: harness.subframeWindow,
    });
    assert.deepEqual(harness.electronMock.webFrame.calls, [1.1]);
  });

  it("中继拒绝未知来源的 postMessage", () => {
    harness.dispatchMessage({
      data: { type: "kw:ctrl-wheel-zoom", deltaY: -120, deltaMode: 0 },
      source: {},
    });
    assert.deepEqual(harness.electronMock.webFrame.calls, []);
  });

  it("中继拒绝形状非法/类型不对的消息", () => {
    const src = harness.subframeWindow;
    harness.dispatchMessage({ data: { type: "other", deltaY: -120 }, source: src });
    harness.dispatchMessage({ data: { type: "kw:ctrl-wheel-zoom", deltaY: "x" }, source: src });
    harness.dispatchMessage({ data: { type: "kw:ctrl-wheel-zoom", deltaY: NaN }, source: src });
    harness.dispatchMessage({ data: null, source: src });
    assert.deepEqual(harness.electronMock.webFrame.calls, []);
  });

  it("顶层与中继共享累积器：-20（顶层）+ -40（中继）= 步进一档", () => {
    harness.dispatchWheel({ ctrlKey: true, deltaY: -20 });
    assert.deepEqual(harness.electronMock.webFrame.calls, []);
    harness.dispatchMessage({
      data: { type: "kw:ctrl-wheel-zoom", deltaY: -40, deltaMode: 0 },
      source: harness.subframeWindow,
    });
    assert.deepEqual(harness.electronMock.webFrame.calls, [1.1]);
  });

  it("中继也支持 deltaMode=1 按行换算", () => {
    harness.dispatchMessage({
      data: { type: "kw:ctrl-wheel-zoom", deltaY: -4, deltaMode: 1 },
      source: harness.subframeWindow,
    });
    assert.deepEqual(harness.electronMock.webFrame.calls, [1.1]);
  });

  it("注册捕获阶段 keydown 监听", () => {
    const keydown = harness.windowMock.handlers.keydown;
    assert.equal(keydown?.length, 1);
    assert.deepEqual(keydown?.[0]?.options, { capture: true });
  });

  it("Ctrl+= 放大一档并拦截事件", () => {
    const event = harness.dispatchKeydown({ ctrlKey: true, key: "=" });
    assert.equal(event.defaultPrevented, true);
    assert.equal(event.propagationStopped, true);
    assert.deepEqual(harness.electronMock.webFrame.calls, [1.1]);
  });

  it("Ctrl+Shift+=（e.key='+'）同样放大", () => {
    harness.dispatchKeydown({ ctrlKey: true, key: "+" });
    assert.deepEqual(harness.electronMock.webFrame.calls, [1.1]);
  });

  it("Ctrl+- 缩小一档，Ctrl+0 还原 100%", () => {
    harness.dispatchKeydown({ ctrlKey: true, key: "-" });
    assert.deepEqual(harness.electronMock.webFrame.calls, [0.9]);
    harness.electronMock.webFrame.factor = 1.5;
    harness.electronMock.webFrame.calls.length = 0;
    harness.dispatchKeydown({ ctrlKey: true, key: "0" });
    assert.deepEqual(harness.electronMock.webFrame.calls, [1]);
  });

  it("Cmd（metaKey）等同 Ctrl", () => {
    harness.dispatchKeydown({ metaKey: true, key: "=" });
    assert.deepEqual(harness.electronMock.webFrame.calls, [1.1]);
  });

  it("无修饰键的 = / 非缩放组合键一律放行", () => {
    const plain = harness.dispatchKeydown({ key: "=" });
    assert.equal(plain.defaultPrevented, false);
    const other = harness.dispatchKeydown({ ctrlKey: true, key: "a" });
    assert.equal(other.defaultPrevented, false);
    assert.equal(other.propagationStopped, false);
    assert.deepEqual(harness.electronMock.webFrame.calls, []);
  });

  it("按键中继：子 frame 的 Ctrl+= 经校验后放大", () => {
    harness.dispatchMessage({
      data: { type: "kw:ctrl-key-zoom", key: "=" },
      source: harness.subframeWindow,
    });
    assert.deepEqual(harness.electronMock.webFrame.calls, [1.1]);
  });

  it("按键中继拒绝未知来源与非法形状", () => {
    harness.dispatchMessage({ data: { type: "kw:ctrl-key-zoom", key: "=" }, source: {} });
    harness.dispatchMessage({ data: { type: "kw:ctrl-key-zoom", key: "a" }, source: harness.subframeWindow });
    harness.dispatchMessage({ data: { type: "kw:ctrl-key-zoom", key: 5 }, source: harness.subframeWindow });
    harness.dispatchMessage({ data: { type: "kw:ctrl-key-zoom" }, source: harness.subframeWindow });
    assert.deepEqual(harness.electronMock.webFrame.calls, []);
  });
});
