import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { defaultSelectionPrompts, type SelectionPrompt } from "@knowledge-world/shared";
import type { ChatPanelHandle } from "../ChatPanel/ChatPanel.js";
import type { MobileView } from "../MobileBottomNav/MobileBottomNav.js";
import { getUserId } from "../../services/config.js";
import { apiGetSelectionPrompts } from "../../services/api/selection-prompts.js";
import {
  closeSelectionAsk,
  getSelectionAskSnapshot,
  setSelectionAskMode,
  subscribeSelectionAsk,
} from "../../services/selection/selection-ask-store.js";
import {
  composePresetPrompt,
  describeSelectionLocation,
  describeSelectionSource,
  resolveSendPrompt,
} from "../../services/selection/selection-format.js";
import { SelectionIcon, type SelectionIconName } from "./SelectionIcons.js";
import {
  SelectionPresetManager,
  type SelectionPresetManagerHandle,
} from "./SelectionPresetManager.js";
import { computeMenuPlacement } from "./selection-menu-position.js";
import "./SelectionMenu.css";

export interface SelectionMenuProps {
  isMobile: boolean;
  chatPanelRef: RefObject<ChatPanelHandle | null>;
  setMobileView: (view: MobileView) => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

function sourceIconName(sourceType: "page" | "note" | "wrongbook"): SelectionIconName {
  if (sourceType === "note") return "note";
  if (sourceType === "wrongbook") return "book";
  return "page";
}

function isImeComposingKey(event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

export function SelectionMenu({ isMobile, chatPanelRef, setMobileView }: SelectionMenuProps) {
  const { t } = useTranslation();
  const request = useSyncExternalStore(subscribeSelectionAsk, getSelectionAskSnapshot, getSelectionAskSnapshot);
  const context = request?.context ?? null;
  const userId = getUserId();
  const [presets, setPresets] = useState<SelectionPrompt[]>(() => defaultSelectionPrompts());
  const [presetsLoading, setPresetsLoading] = useState(false);
  const [presetsFailed, setPresetsFailed] = useState(false);
  const [input, setInput] = useState("");
  const [quoteExpanded, setQuoteExpanded] = useState(false);
  const [quoteOverflow, setQuoteOverflow] = useState(false);
  const [managerOpen, setManagerOpen] = useState(false);
  const [keyboardOffset, setKeyboardOffset] = useState(0);
  const [placement, setPlacement] = useState<{ left: number; top: number; placedAbove: boolean } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const quoteTextRef = useRef<HTMLDivElement>(null);
  const managerRef = useRef<SelectionPresetManagerHandle>(null);

  // 移动端软键盘弹出时，把底部弹层抬到可视区域上方（iOS Safari 的 fixed 元素会被键盘遮住）。
  useEffect(() => {
    if (!isMobile || !request) {
      setKeyboardOffset(0);
      return;
    }
    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    if (!vv) return;
    const update = () => {
      const offset = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      setKeyboardOffset(Math.round(offset));
    };
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, [isMobile, request]);

  // 组件卸载（登出 / 布局切换）时清掉残留菜单状态，避免下次挂载又弹出来。
  useEffect(() => () => {
    closeSelectionAsk();
  }, []);

  // 新选区到达或关闭：重置输入 / 引文展开 / 管理弹窗。
  useEffect(() => {
    setInput("");
    setQuoteExpanded(false);
    setManagerOpen(false);
  }, [context]);

  // 打开菜单时从后端拉取最新预设（跨设备同步）；移动端选区气泡阶段不预拉，避免拖动选区时反复请求。
  useEffect(() => {
    if (!request || request.mode !== "menu") return;
    let cancelled = false;
    setPresetsLoading(true);
    setPresetsFailed(false);
    apiGetSelectionPrompts(userId)
      .then((res) => {
        if (cancelled) return;
        setPresets(Array.isArray(res.prompts) ? res.prompts : defaultSelectionPrompts());
      })
      .catch((err) => {
        if (cancelled) return;
        console.warn("[SelectionMenu] load prompts failed:", err instanceof Error ? err.message : String(err));
        setPresets(defaultSelectionPrompts());
        setPresetsFailed(true);
      })
      .finally(() => {
        if (!cancelled) setPresetsLoading(false);
      });
    return () => { cancelled = true; };
  }, [context, request?.mode, userId]);

  // 点击菜单/气泡外或按 Esc 关闭；管理弹窗打开时由其自行处理 Esc 与遮罩点击。
  useEffect(() => {
    if (!request) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (managerOpen) return;
      const target = event.target as Node | null;
      if (menuRef.current?.contains(target) || pillRef.current?.contains(target)) return;
      closeSelectionAsk();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (managerOpen) {
        event.preventDefault();
        managerRef.current?.handleEscape();
        return;
      }
      closeSelectionAsk();
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [request, managerOpen]);

  // 桌面端打开菜单 / 关闭管理弹窗后自动聚焦输入框，直接打字即可补充要求。
  useEffect(() => {
    if (!request || request.mode !== "menu" || isMobile || managerOpen) return;
    const textarea = inputRef.current;
    if (!textarea) return;
    try {
      textarea.focus({ preventScroll: true });
    } catch {
      textarea.focus();
    }
  }, [request, request?.mode, isMobile, managerOpen]);

  // 引文超过 3 行时显示「展开全文」。
  useLayoutEffect(() => {
    if (!request || request.mode !== "menu" || quoteExpanded) return;
    const measure = () => {
      const el = quoteTextRef.current;
      if (!el) return;
      setQuoteOverflow(el.scrollHeight > el.clientHeight + 2);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [request, request?.mode, context, isMobile, quoteExpanded]);

  // 输入框随内容自动增高（上限由 CSS max-height 控制）。
  useLayoutEffect(() => {
    if (!request || request.mode !== "menu" || managerOpen) return;
    const textarea = inputRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    if (textarea.scrollHeight > 0) {
      textarea.style.height = `${Math.min(textarea.scrollHeight, 94)}px`;
    } else {
      textarea.style.height = "";
    }
  }, [input, request, request?.mode, managerOpen, isMobile]);

  const updatePlacement = useCallback(() => {
    if (isMobile || !request || request.mode !== "menu") {
      setPlacement(null);
      return;
    }
    const el = menuRef.current;
    if (!el) return;
    const width = el.offsetWidth || el.getBoundingClientRect().width || 388;
    const height = el.offsetHeight || el.getBoundingClientRect().height || 320;
    const next = computeMenuPlacement(
      request.anchor,
      { width, height },
      { width: window.innerWidth, height: window.innerHeight },
    );
    setPlacement((prev) => (
      prev && prev.left === next.left && prev.top === next.top && prev.placedAbove === next.placedAbove ? prev : next
    ));
  }, [isMobile, request]);

  useLayoutEffect(() => {
    if (isMobile || !request || request.mode !== "menu") return;
    updatePlacement();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && menuRef.current) {
      observer = new ResizeObserver(updatePlacement);
      observer.observe(menuRef.current);
    }
    window.addEventListener("resize", updatePlacement);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updatePlacement);
    };
  }, [updatePlacement, isMobile, context, managerOpen, quoteExpanded, presetsLoading, presetsFailed, presets, input]);

  const sendPrompt = useCallback((prompt: string) => {
    const current = getSelectionAskSnapshot();
    if (!current) return;
    const trimmed = prompt.trim();
    if (!trimmed) return;
    closeSelectionAsk();
    if (isMobile) setMobileView("chat");
    chatPanelRef.current?.sendMessageWithSelection(trimmed, current.context);
  }, [chatPanelRef, isMobile, setMobileView]);

  const fillPrompt = useCallback((prompt: string) => {
    const current = getSelectionAskSnapshot();
    if (!current) return;
    closeSelectionAsk();
    if (isMobile) setMobileView("chat");
    chatPanelRef.current?.addSelectionToInput(prompt.trim(), current.context);
  }, [chatPanelRef, isMobile, setMobileView]);

  const openManager = useCallback(() => {
    if (presetsLoading || presetsFailed) return;
    setManagerOpen(true);
  }, [presetsFailed, presetsLoading]);

  const handleInputKeyDown = useCallback((event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || isImeComposingKey(event)) return;
    if (event.shiftKey) return; // Shift+Enter 换行
    event.preventDefault();
    sendPrompt(resolveSendPrompt(input, t));
  }, [input, sendPrompt, t]);

  if (!request || !context) return null;

  if (request.mode === "pill") {
    const rect = request.anchor.rect;
    const viewportW = typeof window !== "undefined" ? window.innerWidth : 1024;
    const viewportH = typeof window !== "undefined" ? window.innerHeight : 768;
    const anchorX = rect ? rect.left + rect.width / 2 : request.anchor.x;
    const anchorY = rect ? rect.bottom : request.anchor.y;
    const pillStyle: CSSProperties = {
      position: "fixed",
      left: clamp(anchorX, 60, Math.max(60, viewportW - 60)),
      top: clamp(anchorY + 8, 8, Math.max(8, viewportH - 56)),
      zIndex: 1200,
    };
    return (
      <button
        ref={pillRef}
        type="button"
        className="selection-ask-pill"
        style={pillStyle}
        data-testid="selection-ask-pill"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => setSelectionAskMode("menu")}
      >
        <SelectionIcon name="spark" />
        <span>{t("selection.askAi")}</span>
      </button>
    );
  }

  const sourceLabel = describeSelectionSource(context.source, t);
  const locationLabel = describeSelectionLocation(context, t);
  const viewportW = typeof window !== "undefined" ? window.innerWidth : 1024;
  const viewportH = typeof window !== "undefined" ? window.innerHeight : 768;

  let panelStyle: CSSProperties;
  if (isMobile) {
    panelStyle = {};
  } else if (placement) {
    panelStyle = {
      position: "fixed",
      left: placement.left,
      top: placement.top,
      zIndex: 1200,
      transformOrigin: placement.placedAbove ? "30% bottom" : "30% top",
    };
  } else {
    panelStyle = {
      position: "fixed",
      left: clamp(request.anchor.x, 12, Math.max(12, viewportW - 400)),
      top: clamp(request.anchor.y, 12, Math.max(12, viewportH - 420)),
      zIndex: 1200,
    };
  }

  const manageDisabled = presetsLoading || presetsFailed;
  const manageTitle = presetsFailed ? t("selection.presetsLoadFailed") : t("selection.manageButtonTitle");

  const panel = (
    <div
      ref={menuRef}
      className={isMobile ? "selection-panel selection-panel-mobile" : "selection-panel"}
      style={panelStyle}
      data-testid="selection-menu"
      role="dialog"
      aria-modal="true"
      aria-label={t("selection.menuLabel")}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {isMobile && <div className="selection-sheet-grip" aria-hidden="true" />}
      <button
        type="button"
        className="selection-close-button"
        data-testid="selection-close-button"
        aria-label={t("selection.close")}
        title={t("selection.close")}
        onClick={() => closeSelectionAsk()}
      >
        <SelectionIcon name="x" />
      </button>
      <div className="selection-panel-scroll">
        <div className="selection-preview" data-testid="selection-menu-preview">
          <div className="selection-source-row">
            <span className="selection-source-icon">
              <SelectionIcon name={sourceIconName(context.source.type)} />
            </span>
            <span className="selection-source-text" data-testid="selection-menu-source">{sourceLabel}</span>
          </div>
          <div className="selection-quote">
            <div
              ref={quoteTextRef}
              className={quoteExpanded ? "selection-quote-text is-expanded" : "selection-quote-text"}
              data-testid="selection-quote-text"
            >
              {context.text}
            </div>
            {quoteOverflow && (
              <button
                type="button"
                className={quoteExpanded ? "selection-quote-expand is-open" : "selection-quote-expand"}
                data-testid="selection-quote-expand"
                onClick={() => setQuoteExpanded((prev) => !prev)}
              >
                {quoteExpanded ? t("selection.collapse") : t("selection.expandFull")}
                <SelectionIcon name="chevronDown" />
              </button>
            )}
          </div>
          {locationLabel && (
            <div className="selection-location" data-testid="selection-menu-location">
              <SelectionIcon name="pin" />
              <span>{locationLabel}</span>
            </div>
          )}
          {context.truncated && (
            <div className="selection-truncated" data-testid="selection-truncated">
              <SelectionIcon name="warning" />
              <span>{t("selection.truncated")}</span>
            </div>
          )}
        </div>

        <div className="selection-quick">
          <div className="selection-quick-head">
            <span className="selection-quick-title">
              <SelectionIcon name="spark" />
              {t("selection.quickTitle")}
            </span>
            <button
              type="button"
              className="selection-manage-button"
              data-testid="selection-manage-button"
              disabled={manageDisabled}
              title={manageTitle}
              aria-label={manageTitle}
              onClick={openManager}
            >
              <SelectionIcon name="sliders" />
              {t("selection.managePrompts")}
            </button>
          </div>
          <div className="selection-presets" data-testid="selection-presets">
            {presetsLoading ? (
              <div className="selection-presets-loading" role="status" data-testid="selection-presets-loading">
                <span className="selection-skel selection-skel-a" />
                <span className="selection-skel selection-skel-b" />
                <span className="selection-presets-loading-text">{t("selection.presetsLoading")}</span>
              </div>
            ) : presets.length > 0 ? (
              presets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="selection-preset-button"
                  data-testid={`selection-preset-${preset.id}`}
                  onClick={() => sendPrompt(composePresetPrompt(preset.prompt, input))}
                >
                  <span className="selection-preset-label">{preset.label}</span>
                  <span className="selection-preset-go" aria-hidden="true">
                    <SelectionIcon name="arrowRight" />
                  </span>
                </button>
              ))
            ) : (
              <span className="selection-empty-inline">
                {t("selection.noPresets")}
                <button
                  type="button"
                  className="selection-inline-link"
                  data-testid="selection-empty-manage"
                  disabled={manageDisabled}
                  onClick={openManager}
                >
                  {t("selection.emptyAdd")}
                </button>
              </span>
            )}
          </div>
          {presetsFailed && (
            <div className="selection-presets-notice" role="alert" data-testid="selection-presets-error">
              <SelectionIcon name="warning" />
              <span>{t("selection.presetsLoadFailed")}</span>
            </div>
          )}
        </div>

        <div className="selection-compose-wrap">
          <div className="selection-composer">
            <textarea
              ref={inputRef}
              className="selection-input"
              data-testid="selection-menu-input"
              value={input}
              rows={1}
              placeholder={t("selection.inputPlaceholder")}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleInputKeyDown}
            />
            <div className="selection-composer-bar">
              <button
                type="button"
                className="selection-fill-button"
                data-testid="selection-fill-button"
                aria-label={t("selection.fillToChat")}
                title={t("selection.fillToChat")}
                onClick={() => fillPrompt(input)}
              >
                <SelectionIcon name="fill" />
                {t("selection.fillShort")}
              </button>
              <button
                type="button"
                className="selection-send-button"
                data-testid="selection-send-button"
                aria-label={t("selection.sendToChat")}
                title={t("selection.sendToChat")}
                onClick={() => sendPrompt(resolveSendPrompt(input, t))}
              >
                {t("selection.sendShort")}
                <span className="selection-send-key" aria-hidden="true">
                  <SelectionIcon name="enter" />
                </span>
              </button>
            </div>
          </div>
          {!isMobile && (
            <div className="selection-hintbar">
              <span><kbd>Enter</kbd> {t("selection.hintSend")}</span>
              <span><kbd>Shift</kbd> + <kbd>Enter</kbd> {t("selection.hintNewline")}</span>
              <span><kbd>Esc</kbd> {t("selection.close")}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );

  const manager = managerOpen ? (
    <SelectionPresetManager
      ref={managerRef}
      isMobile={isMobile}
      keyboardOffset={keyboardOffset}
      userId={userId}
      initialPresets={presets}
      onCancel={() => setManagerOpen(false)}
      onSaved={(saved) => {
        setPresets(saved);
        setManagerOpen(false);
      }}
    />
  ) : null;

  if (isMobile) {
    return (
      <>
        <div
          className="selection-sheet-backdrop"
          data-testid="selection-sheet-backdrop"
          style={keyboardOffset > 0 ? { bottom: keyboardOffset } : undefined}
        >
          {panel}
        </div>
        {manager}
      </>
    );
  }
  return (
    <>
      {panel}
      {manager}
    </>
  );
}
