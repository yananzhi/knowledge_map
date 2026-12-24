import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  apiCreateSession,
  apiSetSessionModel,
  type EffectiveModel,
  type LlmCatalogEntry,
} from "../../services/api/index.js";
import { getUserId } from "../../services/config.js";
import type { LlmSelection } from "@knowledge-world/shared";
import { ModelIcon } from "../ModelIcon.js";
import "./ModelSeat.css";

const USER_ID = getUserId();

export interface ModelSeatProps {
  /** 轻量目录（apiGetLlmCatalog）。 */
  catalog: LlmCatalogEntry[];
  /** 全局 active 配置名（跟随全局行展示用）。 */
  activeLlmName: string | null;
  /** 当前会话生效模型（null = 无会话/加载中，此时展示全局）。 */
  effective: EffectiveModel | null;
  sessionId: string | null;
  /** 流式中禁用切换行（E4），菜单仍可查看。 */
  streaming: boolean;
  /** 会话历史是否含图片（vision 横幅条件）。 */
  sessionHasImages: boolean;
  /** 切换成功后通知父组件刷新 effective。 */
  onChanged: (effective: EffectiveModel) => void;
  /** 无会话时首次切换自动建会话，通知父组件加载它。 */
  onSessionCreated?: (sessionId: string) => void;
  onManage?: (configId?: string) => void;
  onPendingChange?: (pending: boolean) => void;
  openRequest?: number;
  onUnavailable?: () => void;
}

/**
 * 聊天框模型座位（P0-4 / UI v2）：一条合并胶囊 + 两个可点区（模型区 / 档位区），
 * 两区各有下拉箭头；点开单面板双区（模型区 + 档位区，档位区仅当前模型有 levels 时出现）。
 * 两端共用（ChatPanel 内渲染）。
 */
export function ModelSeat({
  catalog, activeLlmName, effective, sessionId, streaming, sessionHasImages, onChanged, onSessionCreated, onManage, onPendingChange, openRequest, onUnavailable,
}: ModelSeatProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"model" | "effort">("model");
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestSession = useRef(sessionId);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const effortRef = useRef<HTMLButtonElement>(null);
  requestSession.current = sessionId;
  const modern = catalog.some(entry => entry.config_id);
  const activeEntry = catalog.find(entry => entry.is_active);
  useEffect(() => () => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
  }, []);
  useEffect(() => {
    if (!openRequest) return;
    setMode("model");
    setQuery("");
    setOpen(true);
  }, [openRequest]);

  // 无会话时展示全局 active 条目（新用户首问前即可选模型）；有会话则展示 effective。
  const displayName = effective?.llm_name ?? activeLlmName;
  const currentEntry = useMemo(
    () => (modern
      ? effective ? catalog.find(entry => entry.config_id === effective.config_id && entry.model === effective.model) : activeEntry
      : catalog.find(entry => entry.name === displayName)) ?? null,
    [catalog, displayName, modern, effective, activeEntry],
  );
  // 档位表按条目协议选：responses 且声明了 responses_levels → responses 档（含 max），否则 chat 档。
  const levels = currentEntry?.protocol === "openai-responses" && (currentEntry.responses_levels?.length ?? 0) > 0
    ? currentEntry.responses_levels
    : (currentEntry?.levels ?? []);
  const showEffort = levels.length > 0;

  const defaultDisplay = currentEntry
    ? currentEntry.default_level === "omit"
      ? t("chat.modelSeat.effortOmit")
      : currentEntry.default_level
    : t("chat.modelSeat.effortOmit");
  // 无会话时档位取全局配置自带值（目录 thinking_effort）→ 再缺席则 catalog 默认。
  const effortDisplay = effective?.thinking_effort
    ?? currentEntry?.thinking_effort
    ?? defaultDisplay;

  const triggerLabel = modern && currentEntry ? currentEntry.model : displayName
    ? (showEffort ? `${displayName} · ${effortDisplay}` : displayName)
    : t("chat.modelSeat.triggerFallback");
  // 无可用模型时才禁用 trigger（无会话不是禁用理由：点开即可建会话切换）。
  const triggerDisabled = catalog.length === 0;
  // 档位选中态：会话覆盖 > 全局配置自带 > null（默认行）。
  const displayEffort = effective?.thinking_effort ?? currentEntry?.thinking_effort ?? null;
  const modelName = modern && currentEntry ? currentEntry.model : displayName ?? triggerLabel;
  const scopeLabel = effective?.selected_model ? t("chat.modelSeat.thisSession") : t("chat.modelSeat.followsDefault");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return catalog;
    return catalog.filter(
      (e) => e.name.toLowerCase().includes(q) || e.model.toLowerCase().includes(q),
    );
  }, [catalog, query]);
  const showSearch = catalog.length > 4;

  const flashNotice = (text: string) => {
    setNotice(text);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 4000);
  };

  const mapError = (err: unknown): string => {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("model-unavailable")) return t("chat.modelSeat.errorUnavailable");
    if (msg.includes("unsupported-effort")) return t("chat.modelSeat.errorUnsupportedEffort");
    if (msg.includes("streaming-locked")) return t("chat.modelSeat.errorStreamingLocked");
    return t("chat.modelSeat.errorGeneric");
  };

  const submit = async (patch: { llm_name?: string | null; selection?: LlmSelection | null; thinking_effort?: string | null }) => {
    if (pending || streaming) return;
    setPending(true);
    onPendingChange?.(true);
    setError(null);
    try {
      // 无会话 → 先建会话再落覆盖（首问前选模型场景）。
      let sid = sessionId;
      if (!sid) {
        const created = await apiCreateSession(USER_ID);
        sid = created.session.id;
        onSessionCreated?.(sid);
      }
      const post = () => apiSetSessionModel(USER_ID, sid as string, patch);
      let res;
      try {
        res = await post();
      } catch (err) {
        // done SSE 先到、后端 turn 注销慢半拍 → 409 只重试一次（1.5s 后）。
        if (err instanceof Error && err.message.includes("streaming-locked")) {
          await new Promise((r) => setTimeout(r, 1500));
          res = await post();
        } else {
          throw err;
        }
      }
      if (requestSession.current !== sessionId && requestSession.current !== sid) return;
      onChanged(res.effective_model);
      setOpen(false);
      setQuery("");
      flashNotice(t("chat.modelSeat.switched", {
        name: res.effective_model.model || res.effective_model.llm_name || activeLlmName || "",
        effort: res.effective_model.thinking_effort ?? catalog.find(entry => entry.config_id === res.effective_model.config_id && entry.model === res.effective_model.model)?.default_level ?? defaultDisplay,
      }));
    } catch (err) {
      setError(mapError(err));
      if (err instanceof Error && err.message.includes("model-unavailable")) onUnavailable?.();
    } finally {
      setPending(false);
      onPendingChange?.(false);
    }
  };

  const showStale = !!effective?.stale_override;
  const showVisionWarn = effective?.vision === false && sessionHasImages;
  const showRequiresResponsesWarn = !!currentEntry?.requires_responses
    && currentEntry.protocol !== "openai-responses";
  const rowsDisabled = streaming || pending;

  return (
    <div className="kw-model-seat">
      {showStale && (
        <div
          data-testid="model-seat-stale-banner"
          style={{ fontSize: 12, color: "#8a6d00", background: "#fff8e1", border: "1px solid #ffe082", borderRadius: 6, padding: "6px 10px", marginBottom: 6 }}
        >
          {t("chat.modelSeat.staleOverride", { name: effective!.stale_override })}
        </div>
      )}
      {showVisionWarn && (
        <div
          data-testid="model-seat-vision-banner"
          style={{ fontSize: 12, color: "#8a6d00", background: "#fff8e1", border: "1px solid #ffe082", borderRadius: 6, padding: "6px 10px", marginBottom: 6 }}
        >
          {t("chat.modelSeat.visionStripped")}
        </div>
      )}
      <div className="kw-model-seat-anchor" onKeyDown={event => {
        if (open && event.key === "Escape") {
          event.preventDefault();
          setOpen(false);
          (mode === "effort" ? effortRef : triggerRef).current?.focus();
        }
      }}>
        <div className="kw-model-bar" data-testid="model-seat-bar" role="group" aria-label={t("chat.modelSeat.barAria", { defaultValue: "模型与档位" })}>
          <button
            type="button"
            data-testid="model-seat-trigger"
            ref={triggerRef}
            aria-haspopup="listbox"
            aria-expanded={open && mode === "model"}
            aria-controls="kw-model-seat-menu"
            onClick={() => {
              if (triggerDisabled && onManage) { onManage(); return; }
              setOpen(previous => !previous || mode !== "model");
              setMode("model");
              setError(null);
            }}
            disabled={triggerDisabled && !onManage}
            title={triggerLabel}
            className="kw-model-zone"
          >
            <ModelIcon name="chip" size={15} />
            {pending ? (
              <span className="kw-model-name">{t("chat.modelSeat.loading")}</span>
            ) : triggerDisabled && onManage ? (
              <span className="kw-model-name">{t("settings.addLlmConfig")}</span>
            ) : (
              <>
                <span className="kw-model-name">{modelName}</span>
                {modern && currentEntry && (
                  <>
                    <span className="kw-model-config" title={currentEntry.name}>{currentEntry.name}</span>
                    <span className={`kw-model-scope${effective?.selected_model ? " override" : ""}`}>{scopeLabel}</span>
                  </>
                )}
              </>
            )}
            <span className="kw-model-chevron" aria-hidden="true"><ModelIcon name="chevron" size={12} /></span>
          </button>
          {showEffort && (
            <button
              type="button"
              ref={effortRef}
              aria-expanded={open && mode === "effort"}
              aria-controls="kw-model-seat-menu"
              data-testid="model-seat-effort-trigger"
              title={`${t("chat.modelSeat.effortSection")} · ${effortDisplay}`}
              onClick={() => { setOpen(value => !value || mode !== "effort"); setMode("effort"); setError(null); }}
              className="kw-effort-zone"
            >
              <span className="kw-effort-value">{effortDisplay}</span>
              <span className="kw-model-chevron" aria-hidden="true"><ModelIcon name="chevron" size={12} /></span>
            </button>
          )}
        </div>

        {open && !triggerDisabled && (
          <>
            <div
              data-testid="model-seat-backdrop"
              onClick={() => setOpen(false)}
              className="kw-model-seat-backdrop"
            />
            <div
              id="kw-model-seat-menu"
              data-testid="model-seat-menu"
              className="kw-model-seat-menu"
              onKeyDown={event => {
                if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
                if (!buttons.length) return;
                const index = buttons.findIndex(button => button === event.target);
                event.preventDefault();
                buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
              }}
            >
              {mode === "model" && <>
                <div className="kw-seat-heading"><ModelIcon name="layers" />
                  {t("chat.modelSeat.modelSection")}
                </div>
                {showSearch && (
                  <div className="kw-seat-search"><ModelIcon name="search" size={15} />
                    <input
                      data-testid="model-seat-search"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder={t("chat.modelSeat.searchPlaceholder")}
                      aria-label={t("chat.modelSeat.searchPlaceholder")}
                    />
                  </div>
                )}
                {filtered.length === 0 && (
                  <div style={{ padding: "8px 12px", fontSize: 13, color: "#999" }}>
                    {t("chat.modelSeat.emptyModels")}
                  </div>
                )}
                {(modern || effective?.from_session || showStale) && (
                  <button
                    type="button"
                    data-testid="model-seat-follow-global"
                    disabled={rowsDisabled}
                    onClick={() => { void submit({ ...(modern ? { selection: null } : { llm_name: null }), thinking_effort: null }); }}
                    className="kw-seat-option kw-seat-follow"
                    aria-pressed={!effective?.selected_model && (!effective?.from_session || modern)}
                  >
                    <ModelIcon name="globe" /><span>{t("chat.modelSeat.followGlobal", { value: activeEntry ? `${activeEntry.name} · ${activeEntry.model}` : activeLlmName ?? "—" })}</span>
                  </button>
                )}
                {filtered.map((e, index) => {
                  const selected = modern ? !!effective?.selected_model && e === currentEntry : e.name === displayName;
                  const groupStart = modern && (index === 0 || filtered[index - 1].config_id !== e.config_id);
                  return <React.Fragment key={e.config_id ? `${e.config_id}:${e.model}` : e.name}>
                    {groupStart && <div className="kw-model-seat-group"><ModelIcon name="server" size={13} />{e.name}</div>}
                    <button
                      type="button"
                      data-testid={`model-seat-model-${e.config_id ? e.model : e.name}`}
                      disabled={rowsDisabled || e.available === false}
                      onClick={() => {
                        if (selected) { setOpen(false); return; }
                        void submit({ ...(e.config_id ? { selection: { config_id: e.config_id, model: e.model } } : { llm_name: e.name }), thinking_effort: null });
                      }}
                      className="kw-seat-option" aria-pressed={selected}
                    >
                      <ModelIcon name="chip" size={15} />
                      <span className="kw-seat-option-label">{modern ? e.model : e.name}</span>
                      {modern ? e.vision === true && <span className="kw-seat-capability" title={t("chat.modelSeat.images")} aria-label={t("chat.modelSeat.images")} role="img"><ModelIcon name="image" size={15} /></span>
                        : <small>{e.model}</small>}
                      {selected && <ModelIcon name="check" size={15} />}
                    </button>
                  </React.Fragment>;
                })}
                {onManage && <button type="button" onClick={() => { setOpen(false); onManage(currentEntry?.config_id); }} className="kw-seat-option kw-seat-manage">
                  <ModelIcon name="sliders" />{t("chat.modelSeat.manage", { defaultValue: "Manage models" })}
                </button>}
                {streaming && <small className="kw-model-seat-group">{t("chat.modelSeat.errorStreamingLocked")}</small>}
              </>}

              {showEffort && (!modern || mode === "effort") && (
                <>
                  <div style={{ borderTop: "1px solid #eee", marginTop: 6, padding: "8px 12px 6px", fontSize: 11, color: "#999" }}>
                    {t("chat.modelSeat.effortSection")}
                  </div>
                  <button
                    type="button"
                    data-testid="model-seat-effort-default"
                    disabled={rowsDisabled}
                    onClick={() => { void submit({ thinking_effort: null }); }}
                    className="kw-seat-option" aria-pressed={displayEffort === null}
                  >
                    <span>{t("chat.modelSeat.effortDefault", { value: defaultDisplay })}</span>
                    {displayEffort === null && <ModelIcon name="check" size={15} />}
                  </button>
                  {levels.map((lv) => {
                    const selected = displayEffort === lv;
                    return (
                      <button
                        key={lv}
                        type="button"
                        data-testid={`model-seat-effort-${lv}`}
                        disabled={rowsDisabled}
                        onClick={() => {
                          if (selected) { setOpen(false); return; }
                          void submit({ thinking_effort: lv });
                        }}
                        className="kw-seat-option" aria-pressed={selected}
                      >
                        <span>{lv}</span>
                        {selected && <ModelIcon name="check" size={15} />}
                      </button>
                    );
                  })}
                  {showRequiresResponsesWarn && (
                    <div style={{ padding: "6px 12px", fontSize: 11, color: "#c00" }}>
                      {t("settings.thinkingEffortResponsesOnly")}
                    </div>
                  )}
                </>
              )}

              {error && (
                <div style={{ padding: "6px 12px", fontSize: 12, color: "#d32f2f" }}>{error}</div>
              )}
            </div>
          </>
        )}
      </div>
      {notice && (
        <div className="kw-model-seat-notice" role="status" style={{ fontSize: 12, color: "#4caf50", marginTop: 4 }}>{notice}</div>
      )}
    </div>
  );
}
