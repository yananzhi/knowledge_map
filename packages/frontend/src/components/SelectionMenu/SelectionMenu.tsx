import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type RefObject } from "react";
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
import { SelectionPresetManager } from "./SelectionPresetManager.js";
import "./SelectionMenu.css";

export interface SelectionMenuProps {
  isMobile: boolean;
  chatPanelRef: RefObject<ChatPanelHandle | null>;
  setMobileView: (view: MobileView) => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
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
  const [view, setView] = useState<"menu" | "manage">("menu");
  const [keyboardOffset, setKeyboardOffset] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);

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

  // 新选区到达：重置输入/视图。
  useEffect(() => {
    if (!context) return;
    setInput("");
    setView("menu");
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

  // 点击菜单/气泡外或按 Esc 关闭。
  useEffect(() => {
    if (!request) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (menuRef.current?.contains(target) || pillRef.current?.contains(target)) return;
      closeSelectionAsk();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeSelectionAsk();
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [request]);

  if (!request || !context) return null;

  const sendPrompt = (prompt: string) => {
    const current = getSelectionAskSnapshot();
    if (!current) return;
    const trimmed = prompt.trim();
    if (!trimmed) return;
    closeSelectionAsk();
    if (isMobile) setMobileView("chat");
    chatPanelRef.current?.sendMessageWithSelection(trimmed, current.context);
  };

  const fillPrompt = (prompt: string) => {
    const current = getSelectionAskSnapshot();
    if (!current) return;
    closeSelectionAsk();
    if (isMobile) setMobileView("chat");
    chatPanelRef.current?.addSelectionToInput(prompt.trim(), current.context);
  };

  const sourceLabel = describeSelectionSource(context.source, t);
  const locationLabel = describeSelectionLocation(context, t);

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
      transform: "translateX(-50%)",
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
        {t("selection.askAi")}
      </button>
    );
  }

  const viewportW = typeof window !== "undefined" ? window.innerWidth : 1024;
  const viewportH = typeof window !== "undefined" ? window.innerHeight : 768;
  const panelStyle: CSSProperties = isMobile
    ? {}
    : {
        position: "fixed",
        left: clamp(request.anchor.x, 8, Math.max(8, viewportW - 348)),
        top: clamp(request.anchor.y, 8, Math.max(8, viewportH - 420)),
        zIndex: 1200,
      };

  const panel = (
    <div
      ref={menuRef}
      className={isMobile ? "selection-panel selection-panel-mobile" : "selection-panel"}
      style={panelStyle}
      data-testid="selection-menu"
      role="dialog"
      aria-label={t("selection.menuLabel")}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className="selection-close-button"
        data-testid="selection-close-button"
        aria-label={t("selection.close")}
        title={t("selection.close")}
        onClick={() => closeSelectionAsk()}
      >
        ×
      </button>
      {view === "manage" ? (
        <div className="selection-panel-scroll">
          <SelectionPresetManager
            userId={userId}
            initialPresets={presets}
            onCancel={() => setView("menu")}
            onSaved={(saved) => {
              setPresets(saved);
              setView("menu");
            }}
          />
        </div>
      ) : (
        <div className="selection-panel-scroll">
          <div className="selection-preview" data-testid="selection-menu-preview">
            <div className="selection-preview-text">{context.text}</div>
            <div className="selection-preview-meta">
              <span data-testid="selection-menu-source">{sourceLabel}</span>
              {locationLabel && <span data-testid="selection-menu-location"> · {locationLabel}</span>}
            </div>
            {context.truncated && (
              <div className="selection-preview-warning">{t("selection.truncated")}</div>
            )}
          </div>
          <div className="selection-presets" data-testid="selection-presets">
            {presetsLoading && <span className="selection-hint">{t("selection.presetsLoading")}</span>}
            {!presetsLoading && presets.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="selection-preset-button"
                data-testid={`selection-preset-${preset.id}`}
                onClick={() => sendPrompt(composePresetPrompt(preset.prompt, input))}
              >
                {preset.label}
              </button>
            ))}
            {!presetsLoading && presets.length === 0 && (
              <span className="selection-hint">{t("selection.noPresets")}</span>
            )}
          </div>
          {presetsFailed && (
            <div className="selection-hint selection-error" data-testid="selection-presets-error">
              {t("selection.presetsLoadFailed")}
            </div>
          )}
          <textarea
            className="selection-input"
            data-testid="selection-menu-input"
            value={input}
            rows={2}
            placeholder={t("selection.inputPlaceholder")}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                sendPrompt(resolveSendPrompt(input, t));
              }
            }}
          />
          <div className="selection-actions">
            <button
              type="button"
              className="selection-link-button"
              data-testid="selection-manage-button"
              disabled={presetsLoading || presetsFailed}
              title={presetsFailed ? t("selection.presetsLoadFailed") : undefined}
              onClick={() => setView("manage")}
            >
              {t("selection.managePrompts")}
            </button>
            <div className="selection-actions-buttons">
              <button
                type="button"
                className="selection-secondary-button"
                data-testid="selection-fill-button"
                onClick={() => fillPrompt(input)}
              >
                {t("selection.fillToChat")}
              </button>
              <button
                type="button"
                className="selection-primary-button"
                data-testid="selection-send-button"
                onClick={() => sendPrompt(resolveSendPrompt(input, t))}
              >
                {t("selection.sendToChat")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  if (isMobile) {
    return (
      <div
        className="selection-sheet-backdrop"
        data-testid="selection-sheet-backdrop"
        style={keyboardOffset > 0 ? { bottom: keyboardOffset } : undefined}
      >
        {panel}
      </div>
    );
  }
  return panel;
}
