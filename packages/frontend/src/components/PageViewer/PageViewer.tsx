import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDeploymentMode } from "../../contexts/DeploymentModeContext.js";
import { getDefaultBaseUrl } from "../../services/api/index.js";
import { apiFindMovedTarget, type MovedTarget } from "../../services/api/operations.js";
import { getCurrentMapId } from "../../services/map-scope.js";
import { getUserId } from "../../services/config.js";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import { localizePageAssetUrls, PAGE_ASSET_PREFIX } from "@knowledge-world/shared";
import {
  SelectionBridgePayloadSchema,
  injectSelectionBridge,
  installSelectionBridgeInDocument,
} from "../../services/selection/page-bridge-script.js";
import { buildPageSelectionContext } from "../../services/selection/context-builders.js";
import { closeSelectionAsk, openSelectionAsk } from "../../services/selection/selection-ask-store.js";

interface PageViewerProps {
  url: string;
  /** Page content has been updated on server — show refresh indicator */
  needsRefresh?: boolean;
  /** Callback to refresh the page (remount iframe) */
  onRefresh?: () => void;
  onNavigateBack?: () => void;
  onSubmitAnswers?: (payload: { answers: Record<string, string | string[]>; nodeId: string; htmlFile: string }) => void;
  /** Callback to open a help/manual page in a new tab (from postMessage in iframe) */
  onOpenHelpPage?: (page: string) => void;
  /**
   * P2-2c：旧地址找回。页面 404 且查到移入记录时，占位上的[打开目标]回调，
   * 由 Layout 切图并打开目标页。缺席时只展示提示、不给按钮。
   */
  onOpenMovedTarget?: (target: MovedTarget & { sourceUrl: string }) => void;
}

export interface ParsedPageUrl {
  userId: string;
  /** 显式地址中的地图；旧式地址为 null（调用方用当前图）。 */
  mapId: string | null;
  nodeId: string;
  fileName: string;
}

/** 解析页面 URL（显式/旧式地址，兼容绝对地址与 viz 中段）。非页面地址返回 null。 */
export function parsePageUrl(url: string): ParsedPageUrl | null {
  const path = url.replace(/^https?:\/\/[^/]+/, "");
  const explicit = /\/api\/users\/([^/]+)\/maps\/([^/]+)\/pages\/([^/]+)\/(?:viz\/)?([^/?#]+)/.exec(path);
  if (explicit) {
    return { userId: explicit[1], mapId: explicit[2], nodeId: explicit[3], fileName: explicit[4] };
  }
  const legacy = /\/api\/pages\/([^/]+)\/([^/]+)\/(?:viz\/)?([^/?#]+)/.exec(path);
  if (legacy) {
    return { userId: legacy[1], mapId: null, nodeId: legacy[2], fileName: legacy[3] };
  }
  return null;
}

/**
 * Fix postMessage targetOrigin in HTML content for Electron desktop mode.
 *
 * In Electron, the parent page runs on file:// protocol. When HTML is loaded
 * via srcdoc, the iframe's origin is "null" (opaque origin per spec). If the
 * HTML content uses `window.location.origin` as the targetOrigin for
 * `postMessage`, it resolves to the string "null" — which is an invalid
 * targetOrigin and causes a SyntaxError/DOMException.
 *
 * This function replaces `window.location.origin` used as the targetOrigin
 * argument in postMessage calls with `"*"`, which allows the message to be
 * delivered to any origin.
 *
 * This fix is applied at injection time so it works regardless of whether the
 * HTML source (seed data, Agent-generated pages, or cached pages) has been
 * updated with the correct targetOrigin.
 */
function fixPostMessageTargetOrigin(html: string): string {
  // Replace targetOrigin argument 'window.location.origin' with '"*"'
  // in postMessage calls. Matches: , window.location.origin) with optional
  // trailing semicolon. We only replace the targetOrigin, not the message payload.
  // The pattern `, window.location.origin)` is specific enough to avoid
  // false positives on other uses of window.location.origin.
  return html.replace(
    /,\s*window\.location\.origin\s*\)/g,
    ', "*")'
  );
}

export function PageViewer({ url, needsRefresh, onRefresh, onNavigateBack, onSubmitAnswers, onOpenHelpPage, onOpenMovedTarget }: PageViewerProps) {
  const { t } = useTranslation();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const deploymentMode = useDeploymentMode();
  const isMobile = useIsMobile();
  const [htmlContent, setHtmlContent] = useState<string | null>(null);
  /**
   * P2-2c 已移入占位：页面 404 时查操作记录。
   * found → 展示“已移入 X / Y + 打开目标”；missing → 展示不存在；
   * null → 未检查或检查中（正常渲染 iframe）。
   */
  const [moved, setMoved] = useState<
    | { kind: "found"; target: MovedTarget }
    | { kind: "missing" }
    | null
  >(null);

  // URL 变化即重置占位（旧检查结果不得串到新页）。
  useEffect(() => {
    setMoved(null);
  }, [url]);

  const lookupMoved = (parsed: ParsedPageUrl): void => {
    const fromMapId = parsed.mapId ?? getCurrentMapId();
    if (!fromMapId) {
      setMoved({ kind: "missing" });
      return;
    }
    void apiFindMovedTarget(getUserId(), {
      fromMapId,
      nodeId: parsed.nodeId,
      sourceFile: parsed.fileName,
    })
      .then((target) => {
        setMoved(target ? { kind: "found", target } : { kind: "missing" });
      })
      .catch(() => {
        // 查找失败不炸页：按普通缺页展示（与旧行为一致）。
        setMoved({ kind: "missing" });
      });
  };

  /** server 模式 iframe 载入后嗅探：JSON 错误体 ⇒ 页面缺失，走已移入查找。 */
  const handleIframeLoad = (): void => {
    // 页面刷新/重载后原选区已失效：关闭可能仍开着的划选菜单（iOS 刷新后菜单卡住的修复）。
    closeSelectionAsk();
    try {
      const doc = iframeRef.current?.contentDocument;
      if (!doc) return;
      // 同源 iframe（server 模式页面 / 手册页）注入划选桥接脚本；跨源手册页静默跳过。
      installSelectionBridgeInDocument(doc);
      if (doc.contentType !== "application/json") return;
      const text = doc.body?.textContent ?? "";
      if (!text.includes("Page not found") && !text.includes("error")) return;
      const parsed = parsePageUrl(url);
      if (!parsed) return;
      lookupMoved(parsed);
    } catch {
      // 跨域/不可读则跳过（保持旧行为）。
    }
  };

  // Desktop mode: load HTML content.
  // Try page:read IPC first; if it fails (handler not registered), fall back
  // to HTTP fetch via the backend server. This handles the case where the
  // old ipc-handlers.ts is not loaded (the new architecture uses HTTP only).
  useEffect(() => {
    if (deploymentMode !== "desktop") return;

    // Manual/help pages: skip IPC, let iframe load via src directly
    // These are static files served from the frontend dist directory
    if (url.startsWith("/manual/")) return;

    // Parse the URL to extract userId, nodeId, fileName
    // URL pattern: /api/pages/{userId}/{nodeId}/{fileName} or /api/pages/{userId}/{nodeId}/viz/{fileName}
    const pagesMatch = url.match(/\/api\/pages\/([^/]+)\/([^/]+)\/(?:viz\/)?([^/]+)$/);
    const historyMatch = url.match(/\/api\/history\/([^/]+)\/file\/([^/]+)\/(.+)$/);

    // 桌面 file:// 下相对 /api 地址无法直接给 iframe：统一走 HTTP 读内容。
    const loadViaHttp = () => {
      const baseUrl = getDefaultBaseUrl();
      if (!baseUrl) return; // No backend URL — can't fetch
      fetch(`${baseUrl}${url}`)
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.text();
        })
        .then((html) => setHtmlContent(injectSelectionBridge(fixPostMessageTargetOrigin(
          localizePageAssetUrls(html, `${baseUrl}${PAGE_ASSET_PREFIX}`),
        ))))
        .catch(() => {
          // P2-2c：桌面端读页失败同样走已移入查找。
          const parsed = parsePageUrl(url);
          if (parsed) lookupMoved(parsed);
        });
    };

    if (pagesMatch) {
      const [, , , ] = pagesMatch;
      const api = (window as unknown as { electronAPI?: { invoke: (ch: string, p: Record<string, unknown>) => Promise<unknown> } }).electronAPI;

      if (api) {
        const [, userId, nodeId, fileName] = pagesMatch;
        api.invoke("page:read", { userId, nodeId, fileName })
          .then((result) => {
            const data = result as { content: string } | null;
            if (data?.content) {
              const baseUrl = getDefaultBaseUrl();
              setHtmlContent(injectSelectionBridge(fixPostMessageTargetOrigin(
                localizePageAssetUrls(data.content, `${baseUrl}${PAGE_ASSET_PREFIX}`),
              )));
            } else {
              // IPC returned no content — try HTTP
              loadViaHttp();
            }
          })
          .catch(() => {
            // IPC failed (e.g. handler not registered) — fall back to HTTP
            loadViaHttp();
          });
      } else {
        // No electronAPI — use HTTP directly
        loadViaHttp();
      }
    } else if (historyMatch) {
      // Historical file: read from git via history IPC
      // For history files, we fall back to srcdoc with an error message
      // since reading historical files via IPC is more complex
      setHtmlContent(`<html><body><p style="color:#999;text-align:center;margin-top:40px">${t("page.historyPreviewDesktopUnsupported")}</p></body></html>`);
    } else if (url.startsWith("/api/")) {
      // 显式地图地址（/api/users/…/maps/…/pages/…）等：桌面 file:// 下必须走 HTTP。
      loadViaHttp();
    }
  }, [url, deploymentMode]);

  useEffect(() => {
    function handleMessage(event: MessageEvent) {
      // 页面标签现在是保活的：同一个 window 上可能挂着多个 PageViewer 监听器。
      // 只处理来自自己 iframe 的消息，否则一个页面的动作会被其它隐藏标签重复执行。
      // 手工 dispatch 的合成事件没有 source，保持旧行为（测试依赖这一点）。
      if (event.source && event.source !== iframeRef.current?.contentWindow) return;

      const { action, payload } = event.data || {};

      // Known actions that may come from cross-origin iframes in desktop mode.
      // In Electron, the app may run on file:// protocol while iframes are
      // loaded via http://localhost (or use srcdoc which has origin "null").
      // We accept known actions from any origin, but validate the payload
      // to ensure security. Unknown actions still require same-origin.
      const crossOriginActions = new Set([
        "open_help_page",
        "navigate_back",
        "submit_answers",
        "evaluate_answers",
        "selection_context",
        "selection_dismiss",
      ]);

      if (crossOriginActions.has(action)) {
        if (action === "selection_dismiss") {
          closeSelectionAsk();
          return;
        }
        if (action === "selection_context") {
          const parsedPayload = SelectionBridgePayloadSchema.safeParse(payload);
          if (!parsedPayload.success) return;
          const p = parsedPayload.data;
          const parsedUrl = parsePageUrl(url);
          const context = buildPageSelectionContext(
            p,
            url,
            parsedUrl ? { nodeId: parsedUrl.nodeId, fileName: parsedUrl.fileName } : null,
          );
          if (!context) return;
          const iframeRect = iframeRef.current?.getBoundingClientRect();
          const baseLeft = iframeRect?.left ?? 0;
          const baseTop = iframeRect?.top ?? 0;
          const r = p.rect;
          const screenRect = r
            ? {
                left: baseLeft + r.left,
                top: baseTop + r.top,
                right: baseLeft + r.right,
                bottom: baseTop + r.bottom,
                width: r.width,
                height: r.height,
              }
            : undefined;
          if (p.kind === "contextmenu") {
            const x = p.point ? baseLeft + p.point.x : baseLeft + (p.rect?.left ?? 0);
            const y = p.point ? baseTop + p.point.y : baseTop + (p.rect?.top ?? 0);
            const rect = screenRect && (screenRect.width > 0 || screenRect.height > 0) ? screenRect : undefined;
            openSelectionAsk({
              context,
              anchor: { x, y, ...(rect ? { rect } : {}) },
              mode: "menu",
            });
          } else if (isMobile) {
            const rect = screenRect;
            openSelectionAsk({
              context,
              anchor: {
                x: rect ? rect.left + rect.width / 2 : baseLeft,
                y: rect ? rect.bottom : baseTop,
                ...(rect ? { rect } : {}),
              },
              mode: "pill",
            });
          }
          return;
        }
        // Handle known cross-origin actions
        if (action === "open_help_page" && payload?.page && onOpenHelpPage) {
          onOpenHelpPage(payload.page as string);
          return;
        }
        if (action === "navigate_back" && onNavigateBack) {
          onNavigateBack();
          return;
        }
        if (action === "submit_answers" && onSubmitAnswers) {
          onSubmitAnswers(payload);
          return;
        }
        if (action === "evaluate_answers" && onSubmitAnswers) {
          onSubmitAnswers(payload);
          return;
        }
        // Known action but no handler registered — ignore
        return;
      }

      // Unknown actions: require same-origin for security
      const trustedOrigin = window.location.origin;
      if (event.origin !== trustedOrigin) return;
    }

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [onNavigateBack, onSubmitAnswers, onOpenHelpPage, isMobile, url]);

  const refreshOverlay = needsRefresh && (
    <div
      style={{
        position: "absolute",
        top: 12,
        right: 12,
        zIndex: 10,
      }}
    >
      <button
        onClick={onRefresh}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          padding: "8px 14px",
          border: "none",
          borderRadius: 20,
          backgroundColor: "#ff9800",
          color: "#fff",
          cursor: "pointer",
          fontSize: 13,
          fontWeight: 500,
          fontFamily: "system-ui, -apple-system, sans-serif",
          boxShadow: "0 2px 8px rgba(0,0,0,0.2)",
          whiteSpace: "nowrap",
        }}
        title={t("page.refreshTooltip")}
        aria-label={t("page.refreshTooltip")}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 2v6h-6" />
          <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
          <path d="M3 22v-6h6" />
          <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
        </svg>
        {t("page.refreshButton")}
      </button>
    </div>
  );

  // P2-2c：已移入/缺页占位（替代 404 iframe）。
  if (moved) {
    return (
      <div
        data-testid="page-moved-notice"
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 12,
          color: "#666",
          fontSize: 14,
          flex: 1,
        }}
      >
        <div>
          {moved.kind === "found"
            ? t("page.movedNotice", {
                map: moved.target.targetMapName ?? moved.target.targetMapId,
                node: moved.target.targetNodeId,
              })
            : t("page.movedMissing")}
        </div>
        {moved.kind === "found" && onOpenMovedTarget && (
          <button
            type="button"
            data-testid="page-moved-open"
            onClick={() => onOpenMovedTarget({ ...moved.target, sourceUrl: url })}
            style={{
              padding: "8px 20px",
              border: "none",
              borderRadius: 4,
              background: "#4a90d9",
              color: "#fff",
              cursor: "pointer",
              fontSize: 14,
            }}
          >
            {t("page.openTarget")}
          </button>
        )}
      </div>
    );
  }

  if (deploymentMode === "desktop" && htmlContent !== null) {
    return (
      <>
        <iframe
          ref={iframeRef}
          srcDoc={htmlContent}
          onLoad={() => { closeSelectionAsk(); }}
          // In Electron desktop mode, the parent page uses file:// protocol.
          // srcdoc iframes have origin "null" by spec. Adding allow-same-origin
          // causes Chromium to treat the iframe as having file:// origin, which
          // conflicts with the actual "null" origin and makes postMessage throw
          // DOMException (SecurityError). Removing allow-same-origin fixes this.
          // iframe content only communicates via postMessage — it doesn't need
          // DOM access to the parent page.
          sandbox={
            deploymentMode === "desktop"
              ? "allow-scripts allow-popups"
              : "allow-scripts allow-same-origin allow-fullscreen"
          }
          style={{
            width: "100%",
            height: "100%",
            border: "none",
            flex: 1,
          }}
          title={t("page.iframeTitle")}
        />
        {refreshOverlay}
      </>
    );
  }

  // In desktop mode, resolve manual page URLs against the backend HTTP server
  // (e.g. "http://localhost:3001/manual/quick-start.html") because the app
  // runs on file:// protocol where relative paths like "/manual/xxx.html"
  // resolve to "file:///manual/xxx.html" which doesn't exist.
  const iframeSrc = deploymentMode === "desktop" && url.startsWith("/manual/")
    ? `${getDefaultBaseUrl()}${url}`
    : url;

  // Server mode (or desktop manual pages): load from URL
  return (
    <>
      <iframe
        ref={iframeRef}
        src={iframeSrc}
        onLoad={handleIframeLoad}
        sandbox="allow-scripts allow-same-origin allow-fullscreen"
        style={{
          width: "100%",
          height: "100%",
          border: "none",
          flex: 1,
        }}
        title={t("page.iframeTitle")}
      />
      {refreshOverlay}
    </>
  );
}
