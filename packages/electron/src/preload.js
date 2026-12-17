/**
 * Preload script — bridges renderer process to main process via contextBridge.
 *
 * IMPORTANT: This file MUST use CommonJS (require) syntax, NOT ESM (import).
 * Electron's preload script loader runs in a special renderer context that
 * does not support ESM import statements — the "electron:" protocol is not
 * recognized by Node's ESM loader, causing ERR_UNSUPPORTED_ESM_URL_SCHEME.
 *
 * This file is NOT compiled by tsc. The build script copies it directly to
 * dist/preload.js alongside the tsc-compiled output.
 *
 * @ts-check
 */

/// <reference types="electron" />

const { contextBridge, ipcRenderer, webFrame } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  /**
   * Send a request-response IPC call.
   * @param {string} channel
   * @param {Record<string, unknown>} [params={}]
   * @returns {Promise<unknown>}
   */
  invoke(channel, params = {}) {
    return ipcRenderer.invoke(channel, params);
  },

  /**
   * Subscribe to a streaming event channel.
   * Returns an unsubscribe function.
   * @param {string} streamId
   * @param {(event: Record<string, unknown>) => void} callback
   * @returns {() => void}
   */
  onStream(streamId, callback) {
    const channel = `chat:stream:${streamId}`;
    const handler = (_event, data) => {
      callback(data);
    };
    ipcRenderer.on(channel, handler);
    return () => {
      ipcRenderer.removeListener(channel, handler);
    };
  },

  /**
   * Desktop-only: open native directory picker dialog.
   * @returns {Promise<string | null>}
   */
  async selectDataDir() {
    return ipcRenderer.invoke("desktop:selectDataDir");
  },

  /**
   * Desktop-only: get current data directory path.
   * @returns {Promise<string>}
   */
  async getDataDir() {
    return ipcRenderer.invoke("desktop:getDataDir");
  },

  /**
   * Desktop-only: open native directory picker and return the path only.
   * Does not switch the app data directory (F05 legacy map import).
   * @returns {Promise<string | null>}
   */
  async pickDirectory() {
    return ipcRenderer.invoke("desktop:pickDirectory");
  },

  /**
   * Deployment mode constant — always "desktop" in Electron.
   * @type {"desktop"}
   */
  deploymentMode: "desktop",

  /**
   * Listen for the "Help > User Manual" menu event from the application menu.
   * Returns an unsubscribe function.
   * @param {() => void} callback
   * @returns {() => void}
   */
  onMenuOpenHelp(callback) {
    const handler = () => {
      callback();
    };
    ipcRenderer.on("menu:open-help", handler);
    return () => {
      ipcRenderer.removeListener("menu:open-help", handler);
    };
  },

});

// ====== Page zoom (browser parity): Ctrl+Wheel + Ctrl/Cmd+Plus/Minus/0 ======
//
// Chromium 只把"触控板 pinch"当原生缩放手势；Ctrl+滚轮/快捷键在 Electron 里
// 默认无人消费（只有浏览器 chrome 才接管），Electron 的菜单 role 快捷键在
// Windows 上实测也不触发，所以这里手动实现：捕获阶段拦截，按 Chrome 同款档位
// 调 webFrame 缩放，效果与网页版浏览器缩放一致。键盘匹配 e.key（与布局无关，
// 小键盘归一为同一字符）；按键重复（按住不放）自然连续步进，与浏览器一致。
// capture + stopPropagation 保证地图的 d3-zoom（默认 filter 放行 ctrl+wheel）
// 不会跟页面缩放叠加；普通滚轮（无 Ctrl）原样放行，地图缩放/页面滚动不受影响。
// 学习页在 sandbox iframe 里：iframe 事件冒不到顶层、preload 也不在子 frame
// 运行，所以子 frame 的捕获靠主进程特权注入（见 main.ts），抓到后 postMessage
// 到顶层中继（下方 message 监听器，校验来源后走同一套累积/步进）。
//
// 自包含实现、不抽新文件：preload.js 靠 extraResources 原样拷贝到打包产物，
// 新增 sibling 模块要同步改 electron-builder.yml，收益抵不过风险。

/** Chrome 同款缩放档位（%）：25% ~ 500% */
const ZOOM_LEVELS = [25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500];

/** Ctrl/Cmd+key 缩放键（e.key 值，与键盘布局无关；小键盘加减归一为同一字符） */
const ZOOM_IN_KEYS = ["+", "="];
const ZOOM_OUT_KEYS = ["-", "_"];
const ZOOM_RESET_KEYS = ["0"];

/**
 * 是否缩放键。
 * @param {string} key KeyboardEvent.key
 */
function isZoomKey(key) {
  return ZOOM_IN_KEYS.includes(key) || ZOOM_OUT_KEYS.includes(key) || ZOOM_RESET_KEYS.includes(key);
}

/**
 * 执行一次按键缩放（调用前已由 isZoomKey 判定）。
 * @param {string} key KeyboardEvent.key
 * @param {{ getZoomFactor: () => number, setZoomFactor: (f: number) => void }} frame 一般传 webFrame
 */
function applyZoomKey(key, frame) {
  if (ZOOM_IN_KEYS.includes(key)) {
    frame.setZoomFactor(stepZoomFactor(frame.getZoomFactor(), 1));
  } else if (ZOOM_OUT_KEYS.includes(key)) {
    frame.setZoomFactor(stepZoomFactor(frame.getZoomFactor(), -1));
  } else {
    frame.setZoomFactor(1);
  }
}

/**
 * 从当前缩放比向指定方向步进一档（菜单缩放可能停在档位外，先就近归位）。
 * @param {number} currentFactor 当前 webFrame 缩放比（1 = 100%）
 * @param {1 | -1} direction +1 放大 / -1 缩小
 * @returns {number} 新缩放比
 */
function stepZoomFactor(currentFactor, direction) {
  const pct = currentFactor * 100;
  if (direction > 0) {
    const next = ZOOM_LEVELS.find((lv) => lv > pct + 0.5);
    return (next ?? ZOOM_LEVELS[ZOOM_LEVELS.length - 1]) / 100;
  }
  const prev = [...ZOOM_LEVELS].reverse().find((lv) => lv < pct - 0.5);
  return (prev ?? ZOOM_LEVELS[0]) / 100;
}

/**
 * 在 target 上装页面缩放：Ctrl+滚轮、Ctrl/Cmd+Plus/Minus/0（含子 frame 中继）。
 * 缩放一律走顶层 webFrame（会传导到子 frame，已实测），与浏览器整页缩放一致。
 * @param {{ addEventListener: Function }} target 一般传 window
 * @param {{ getZoomFactor: () => number, setZoomFactor: (f: number) => void }} frame 一般传 webFrame
 */
function setupPageZoom(target, frame) {
  /** 累积滚动量（px）：鼠标一格约 100~120px 走一档，触控板小增量渐进累积 */
  let pendingDeltaY = 0;
  const STEP_THRESHOLD_PX = 50;
  const applyWheelDelta = (deltaY) => {
    pendingDeltaY += deltaY;
    if (pendingDeltaY <= -STEP_THRESHOLD_PX) {
      frame.setZoomFactor(stepZoomFactor(frame.getZoomFactor(), 1));
      pendingDeltaY = 0;
    } else if (pendingDeltaY >= STEP_THRESHOLD_PX) {
      frame.setZoomFactor(stepZoomFactor(frame.getZoomFactor(), -1));
      pendingDeltaY = 0;
    }
  };
  /** 校验 postMessage 来源确是自己的子 frame（contentWindow 身份比对，不透明 origin 也有效） */
  const isFromOwnSubframe = (source) => {
    if (typeof document === "undefined") return false;
    try {
      return [...document.querySelectorAll("iframe")].some((f) => f.contentWindow === source);
    } catch {
      return false;
    }
  };
  target.addEventListener(
    "wheel",
    (event) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      // deltaMode 1 = 按行（Firefox 风格，一行约 16px），换算成 px 再累积
      const deltaY = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      applyWheelDelta(deltaY);
    },
    { passive: false, capture: true },
  );
  // 键盘缩放：Ctrl/Cmd+Plus/Minus/0（另见 main.ts 视图菜单的纯点击项）。
  // 捕获阶段拦截，与页面自有快捷键（ctrl+s/a/c/v/x/z/k）无交集；子 frame 内
  // 的按键由注入脚本中继上来（下方 message 分支），焦点在输入框里同样生效
  // （浏览器级快捷键语义；Ctrl 组合键本来也不会往输入框落字）。
  target.addEventListener(
    "keydown",
    (event) => {
      if (!(event.ctrlKey || event.metaKey) || typeof event.key !== "string") return;
      if (!isZoomKey(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      applyZoomKey(event.key, frame);
    },
    { capture: true },
  );
  // 子 frame 中继：preload 只在顶层 frame 运行，主进程（main.ts）往每个子 frame
  // 特权注入了同样的捕获脚本（滚轮 + 按键），抓到事件后 postMessage 到顶层。
  // 这里校验来源与上报形状后执行：滚轮走累积/步进，按键直接步进/还原。
  target.addEventListener("message", (event) => {
    const data = event.data;
    if (!data) return;
    if (data.type === "kw:ctrl-wheel-zoom") {
      if (!isFromOwnSubframe(event.source)) return;
      if (typeof data.deltaY !== "number" || !Number.isFinite(data.deltaY)) return;
      const deltaY = data.deltaMode === 1 ? data.deltaY * 16 : data.deltaY;
      applyWheelDelta(deltaY);
      return;
    }
    if (data.type === "kw:ctrl-key-zoom") {
      if (!isFromOwnSubframe(event.source)) return;
      if (typeof data.key !== "string" || !isZoomKey(data.key)) return;
      applyZoomKey(data.key, frame);
    }
  });
}

// webFrame 只在 preload 语境存在；typeof guard 让该文件在 Node 里 require 不炸
// （单测 mock electron + window 后可直接加载验证）。
if (typeof window !== "undefined" && webFrame && typeof webFrame.setZoomFactor === "function") {
  setupPageZoom(window, webFrame);
}
