import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { connectionProxyUrl, modelProxyUrl, type LlmModel } from "@knowledge-world/shared";
import { proxyLabel } from "./LlmProxyFields.js";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import { formatTokenCount } from "../../utils/token-count.js";
import type { PublicLlmConnection } from "../../services/api/llm-connections.js";
import { ModelAction, ModelIcon } from "../ModelIcon.js";
import { ProviderMark } from "./ProviderMark.js";
import { testModel, errorText } from "./llm-probes.js";
import type { ModelTask } from "./LlmModelDialog.js";

interface Props {
  userId: string;
  source: PublicLlmConnection;
  busy: boolean;
  active: boolean;
  fresh: string[];
  edit: () => void;
  copy: () => void;
  download: () => void;
  toggleDefault: () => void;
  remove: () => void;
  setDefaultModel: (model: string) => void;
  removeModel: (model: LlmModel) => void;
  openModel: (task: ModelTask) => void;
}

function More({ label, open, toggle, close, children }: {
  label: string; open: boolean; toggle: () => void; close: () => void; children: ReactNode;
}) {
  const parent = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [above, setAbove] = useState(false);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !parent.current?.contains(event.target)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open, close]);

  return <div className="llm-more" ref={parent}>
    <button type="button" className="is-compact llm-flat" ref={trigger} aria-label={label} title={label}
      aria-haspopup="menu" aria-expanded={open} onClick={e => {
        setAbove(e.currentTarget.getBoundingClientRect().bottom > window.innerHeight - 220);
        toggle();
      }}><ModelIcon name="more" /></button>
    {open && <div role="menu" className="llm-menu" data-above={above} onClick={close}>{children}</div>}
  </div>;
}

function TestButton({ userId, source, model }: Pick<Props, "userId" | "source"> & { model: string }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState("");
  const [testing, setTesting] = useState(false);
  async function probe() {
    setStatus("");
    setTesting(true);
    try {
      await testModel(userId, source, source.id, model);
      setStatus(t("settings.connections.passed"));
    } catch (error) { setStatus(errorText(error)); }
    finally { setTesting(false); }
  }
  return <>
    <ModelAction icon="pulse" className="llm-flat llm-test" disabled={testing}
      label={testing ? t("settings.connections.testing") : t("settings.connections.test")} onClick={() => void probe()} />
    {status && <small role="status">{status}</small>}
  </>;
}

export function LlmConnectionCard({ source, active, busy, fresh, edit, copy, download, toggleDefault, remove,
  setDefaultModel, removeModel, openModel, userId }: Props) {
  const { t } = useTranslation();
  const mobile = useIsMobile();
  const listProxy = connectionProxyUrl(source.proxy, "for_list");
  const defaultProxy = connectionProxyUrl(source.proxy, "for_models");
  const direct = t("settings.connections.proxyDirect");
  const [menu, setMenu] = useState<number>();
  const menuProps = (key: number) => ({
    open: menu === key, toggle: () => setMenu(menu === key ? undefined : key), close: () => setMenu(undefined),
  });
  const freshRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (fresh.length) freshRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [fresh]);

  return <article className="llm-detail" aria-label={source.name}>
    <div className="llm-row llm-identity">
      <ProviderMark provider={source.provider} />
      <div className="llm-fill">
        <div className="llm-row"><h2>{source.name}</h2>
          {active && <span className="llm-badge"><ModelIcon name="check" size={13} />{t("settings.connections.globalDefault")}</span>}
        </div>
        <small title={source.base_url}>{source.base_url}</small>
      </div>
      <ModelAction icon="edit" compact={mobile} label={t("settings.connections.editConnection")} disabled={busy} onClick={edit} />
      <More {...menuProps(-1)} label={t("settings.connections.more")}>
        <ModelAction role="menuitem" icon="star" label={t(active ? "settings.connections.clearGlobal" : "settings.connections.setGlobal")}
          disabled={busy} onClick={toggleDefault} />
        <ModelAction role="menuitem" icon="copy" label={t("settings.connections.copyConnection")} disabled={busy} onClick={copy} />
        <ModelAction role="menuitem" icon="download" label={t("settings.connections.export")} onClick={download} />
        <ModelAction role="menuitem" icon="trash" className="danger" label={t("settings.delete")} disabled={busy} onClick={remove} />
      </More>
    </div>
    <div className="llm-proxy-summary">
      <span>{t("settings.connections.proxyListing")} · {listProxy ? proxyLabel(listProxy) : direct}</span>
      <span>{t("settings.connections.proxyDefault")} · {defaultProxy ? proxyLabel(defaultProxy) : direct}</span>
    </div>
    <div className="llm-row llm-model-head">
      <strong>{t("settings.connections.modelList")}</strong><span className="llm-count">{source.models.length}</span>
      <ModelAction icon="plus" className="llm-secondary" disabled={busy} label={t("settings.connections.addModel")}
        onClick={() => openModel({ kind: "add" })} />
    </div>
    <div className="llm-table">
      <div className="llm-headings">
        <span>{t("settings.connections.id")}</span>
        <span className="llm-context">{t("settings.connections.contextShort")}</span>
        <span>{t("settings.connections.actions")}</span>
      </div>
      {source.models.map((row, i) => {
        const isDefault = row.model === source.default_model;
        const url = modelProxyUrl(source.proxy, row);
        const route = row.proxy_url === undefined ? "inherit" : row.proxy_url === null ? "direct" : "custom";
        return <div className="kw-connection-model-row" key={row.model} data-default={isDefault}
          data-fresh={fresh.includes(row.model)} ref={row.model === fresh[0] ? freshRef : null}>
          <div>
            <div className="llm-row llm-model-id">
              <ModelIcon name="layers" /><span>{row.model}</span>
              {isDefault && <span className="llm-badge"><ModelIcon name="star" size={12} />{t("settings.connections.defaultBadge")}</span>}
            </div>
            <span className="llm-proxy-badge" data-route={route} title={url ? proxyLabel(url) : direct}>
              {route === "direct" ? t("settings.connections.proxyForceDirect")
                : (route === "inherit" ? t("settings.connections.proxyInherit") : t("settings.connections.proxyCustom"))
                  + " · " + (url ? proxyLabel(url, true) : direct)}
            </span>
          </div>
          <small className="llm-context">{formatTokenCount(row.context_window_tokens) || t("settings.connections.auto")}</small>
          <TestButton key={url ?? ""} userId={userId} source={source} model={row.model} />
          <ModelAction icon="sliders" compact={mobile} className="llm-flat" label={t("settings.connections.parameters")}
            disabled={busy} onClick={() => openModel({ kind: "edit", row })} />
          <More {...menuProps(i)} label={t("settings.connections.modelMenu", { model: row.model })}>
            <ModelAction role="menuitem" icon="star" label={t(isDefault ? "settings.connections.defaultModel" : "settings.connections.setDefaultModel")}
              disabled={busy || isDefault} onClick={() => setDefaultModel(row.model)} />
            <ModelAction role="menuitem" icon="copy" label={t("settings.connections.copyParams")}
              disabled={busy} onClick={() => openModel({ kind: "copy", row })} />
            <ModelAction role="menuitem" icon="trash" className="danger" label={t("settings.connections.remove")}
              disabled={busy || source.models.length <= 1} onClick={() => removeModel(row)} />
          </More>
        </div>;
      })}
    </div>
    <small className="llm-hint">{t(active ? "settings.connections.globalHint" : "settings.connections.defaultHint",
      { model: source.default_model })}</small>
    {!active && <ModelAction icon="star" className="llm-flat" label={t("settings.connections.setGlobal")}
      disabled={busy} onClick={toggleDefault} />}
  </article>;
}
