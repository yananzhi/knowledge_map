import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { useTranslation } from "react-i18next";
import { LlmConnectionSchema, type LlmConnection } from "@knowledge-world/shared";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import { connectionRequest, type LlmConnectionsResponse, type PublicLlmConnection } from "../../services/api/llm-connections.js";
import { confirmDialog } from "../AppDialog/index.js";
import { ModelAction } from "../ModelIcon.js";
import { LlmConnectionCard } from "./LlmConnectionCard.js";
import { LlmConnectionDialog } from "./LlmConnectionDialog.js";
import { LlmModelDialog, type ModelTask } from "./LlmModelDialog.js";
import { LlmDialog } from "./LlmDialog.js";
import { ProviderMark } from "./ProviderMark.js";
import { editableConnection, importConnection } from "./llm-drafts.js";
import { errorText } from "./llm-probes.js";
import "./LlmConnectionManager.css";

type Editor =
  | { kind: "connection"; value?: LlmConnection; id?: string }
  | { kind: "copy" }
  | { kind: "model"; task: ModelTask };

interface ManagerProps {
  userId: string;
  onChanged: () => void;
  target?: { configId?: string; add?: boolean };
  onReturn?: () => void;
}

export function LlmConnectionManager({ userId, onChanged, target, onReturn }: ManagerProps) {
  const { t } = useTranslation();
  const mobile = useIsMobile();
  const [state, setState] = useState<LlmConnectionsResponse>();
  const [workspace, setWorkspace] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [editor, setEditor] = useState<Editor>();
  const [copyName, setCopyName] = useState("");
  const [filter, setFilter] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState("");
  const [notice, setNotice] = useState("");
  const [fresh, setFresh] = useState<string[]>([]);
  const inputFile = useRef<HTMLInputElement>(null);
  const connections = state?.connections ?? [];
  const active = connections.find(c => c.id === state?.active_llm);
  const source = connections.find(c => c.id === selected) ?? active ?? connections[0];
  const title = t("settings.connections.title");

  useEffect(() => {
    let current = true;
    connectionRequest<LlmConnectionsResponse>(userId).then(value => {
      if (!current) return;
      setState(value);
      if (target) {
        setSelected(target.configId);
        setWorkspace(true);
        setEditor(!value.connections.length ? { kind: "connection" } : undefined);
      }
    }).catch((err: unknown) => { if (current) setIssue(errorText(err)); });
    return () => { current = false; };
  }, [userId, target]);

  function open(next?: Editor) {
    setIssue("");
    setNotice("");
    setEditor(next);
  }
  async function cancel(dirty: boolean) {
    if (busy) return;
    if (dirty) {
      const ok = await confirmDialog({
        title: t("appDialog.unsavedTitle"),
        message: t("settings.connections.discard"),
        confirmLabel: t("appDialog.discard"),
        tone: "warning",
      });
      if (!ok) return;
    }
    open();
  }
  function select(id: string) {
    setSelected(id);
    setFresh([]);
    open();
  }
  async function change(write: () => Promise<string | undefined>, highlight: string[] = [], activate = false) {
    if (busy) return;
    setBusy(true);
    setIssue("");
    setNotice("");
    try {
      const id = await write();
      // Once the write has succeeded, retrying the form could create a duplicate.
      setEditor(undefined);
      setWorkspace(true);
      setFilter(undefined);
      setSelected(id);
      let warning = "";
      if (activate && id) {
        try { await connectionRequest(userId, "/active", "PUT", { id }); }
        catch (err) { warning = t("settings.connections.activationFailed", { error: errorText(err) }); }
      }
      try {
        const next = await connectionRequest<LlmConnectionsResponse>(userId);
        setState(next);
        setFresh(highlight);
      } catch (err) { warning = t("settings.connections.refreshFailed", { error: errorText(err) }); }
      onChanged();
      if (warning) setIssue(warning);
      else if (target && (editor?.kind === "connection" || editor?.kind === "model")) onReturn?.();
      else setNotice(highlight.length ? t("settings.connections.updated", { count: highlight.length }) : t("settings.saved"));
    } catch (err) { setIssue(errorText(err)); }
    finally { setBusy(false); }
  }
  function save(value: LlmConnection, id?: string, highlight?: string[], activate = false) {
    if (!value.name.trim()) { setIssue(t("settings.pleaseEnterName")); return; }
    if (!id && !value.api_key?.trim()) { setIssue(t("settings.pleaseEnterApiKey")); return; }
    if (!value.base_url.trim()) { setIssue(t("settings.connections.urlRequired")); return; }
    if (!value.default_model.trim()) { setIssue(t("settings.connections.chooseDefault")); return; }
    const result = LlmConnectionSchema.safeParse(value);
    if (!result.success) { setIssue(result.error.issues.map(item => item.message).join(" · ")); return; }
    void change(async () => {
      if (!id) return (await connectionRequest<{ id: string }>(userId, "", "POST", result.data)).id;
      await connectionRequest(userId, "/" + encodeURIComponent(id), "PUT", result.data);
      return id;
    }, highlight, activate && !id && connections.length > 0);
  }
  async function importFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try { open({ kind: "connection", value: importConnection(await file.text()) }); }
    catch (err) { setIssue(errorText(err)); }
  }
  async function exportFile(item: PublicLlmConnection) {
    try {
      const result = await connectionRequest(userId, "/" + encodeURIComponent(item.id) + "/export");
      const url = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: "application/json" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = item.name.replace(/[<>:"/\\|?*]/g, "_") + ".kw-llm.json";
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) { setIssue(errorText(err)); }
  }
  if (state?.migration_error) return <section className="kw-llm-connections" aria-label={title}>
    <p role="alert">{t("settings.connections.migrationError")}</p>
    {connections.map(c => <div key={c.id}>{c.name} · {c.default_model}</div>)}
  </section>;
  if (!state) return issue ? <p role="alert">{issue}</p> : <small>{t("common.loading")}</small>;

  const create = <ModelAction icon="plus" className="kw-primary" label={t("settings.addLlmConfig")}
    disabled={busy} onClick={() => open({ kind: "connection" })} />;
  const q = filter?.toLowerCase().trim();
  const found = connections.filter(c => !q || [c.name, c.base_url, ...c.models.map(m => m.model)]
    .some(s => s.toLowerCase().includes(q)));
  const path = source && "/" + encodeURIComponent(source.id);
  return <section className="kw-llm-connections" aria-label={title}>
    {!workspace && !editor && <div className="llm-entry">
      <div className="llm-row"><strong>{title}</strong><span className="llm-count">{connections.length}</span></div>
      <small>{active ? t("settings.connections.globalDefault") + " · " + active.name + " / " + active.default_model
        : t(connections.length ? "settings.connections.noGlobal" : "settings.noLlmConfigured")}</small>
      <div className="llm-row">{create}
        <ModelAction icon="layers" label={t("settings.connections.manage")} className="llm-secondary" onClick={() => setWorkspace(true)} />
      </div>
    </div>}
    {workspace && <LlmDialog workspace title={title} busy={busy} issue={editor ? "" : issue}
      onClose={() => { if (target) onReturn?.(); else { setWorkspace(false); open(); } }}>
      <div className="llm-page">
        <div className="llm-row llm-title">
          <div className="llm-fill"><h1>{title}</h1>{!mobile && <small>{t("settings.connections.description")}</small>}</div>
          <ModelAction icon="upload" compact={mobile} label={t("settings.importFromFile")} disabled={busy}
            onClick={() => inputFile.current?.click()} />
          {create}
          <input type="file" hidden ref={inputFile} accept=".json" onChange={e => void importFile(e)} />
        </div>
        {!source ? <div className="llm-empty">{t("settings.noLlmConfigured")}</div> : <div className="llm-board">
          {mobile ? <label className="llm-mobile-select">{t("settings.connections.switch")}
            <select disabled={busy} value={source.id} onChange={event => select(event.target.value)}>
              {connections.map(c => <option key={c.id} value={c.id}>{c.name} · {c.models.length} {t("settings.connections.models")}</option>)}
            </select></label> : <aside>
            <div className="llm-row"><strong>{t("settings.connections.configs")}</strong>
              <span className="llm-count">{connections.length}</span>
              <ModelAction compact icon="search" className="llm-flat" aria-expanded={filter !== undefined}
                label={t("settings.connections.filter")} onClick={() => setFilter(filter === undefined ? "" : undefined)} />
            </div>
            {filter !== undefined && <input autoFocus type="search" value={filter} onChange={event => setFilter(event.target.value)}
              aria-label={t("settings.connections.filter")} placeholder={t("settings.connections.filter")} />}
            {found.map(c => <button key={c.id} type="button" className="llm-provider" disabled={busy}
              aria-current={source.id === c.id} onClick={() => select(c.id)}>
              <ProviderMark provider={c.provider} /><span className="llm-fill"><strong>{c.name}</strong>
                <small>{c.models.length} {t("settings.connections.models")}{active === c && " · " + t("settings.connections.globalDefault")}</small>
              </span>
            </button>)}
            {!found.length && <small>{t("settings.connections.noMatches")}</small>}
          </aside>}
          <LlmConnectionCard key={source.id} userId={userId} source={source} busy={busy} active={active === source} fresh={fresh}
            edit={() => open({ kind: "connection", id: source.id, value: editableConnection(source) })}
            openModel={task => open({ kind: "model", task })}
            copy={() => { setCopyName(""); open({ kind: "copy" }); }}
            download={() => void exportFile(source)}
            toggleDefault={() => void change(async () => {
              await connectionRequest(userId, "/active", "PUT", { id: source === active ? null : source.id });
              return source.id;
            })}
            remove={() => {
              void (async () => {
                const ok = await confirmDialog({
                  title: t("settings.delete"),
                  message: t("settings.connections.deletePrompt"),
                  confirmLabel: t("common.delete"),
                  tone: "danger",
                });
                if (!ok) return;
                void change(async () => {
                  await connectionRequest(userId, path, "DELETE");
                  return undefined;
                });
              })();
            }}
            setDefaultModel={model => save({ ...editableConnection(source), default_model: model }, source.id)}
            removeModel={row => {
              if (source.models.length < 2) return;
              void (async () => {
                const ok = await confirmDialog({
                  title: t("settings.connections.remove"),
                  message: t("settings.connections.removePrompt"),
                  confirmLabel: t("settings.connections.remove"),
                  tone: "danger",
                });
                if (!ok) return;
                const models = source.models.filter(m => m !== row);
                save({ ...editableConnection(source), models,
                  default_model: source.default_model === row.model ? models[0].model : source.default_model }, source.id);
              })();
            }} />
        </div>}
        {notice && <div className="llm-notice" role="status">{notice}</div>}
      </div>
    </LlmDialog>}
    {editor?.kind === "connection" && <LlmConnectionDialog userId={userId} first={!connections.length}
      initial={editor.value} id={editor.id} names={connections.map(c => c.name)} onClose={cancel} busy={busy} issue={issue}
      onSave={(value, activate) => save(value, editor.id, [], activate)} />}
    {editor?.kind === "model" && source && <LlmModelDialog userId={userId} source={source} task={editor.task}
      onClose={cancel} issue={issue} busy={busy} onSave={(value, ids) => save(value, source.id, ids)} />}
    {editor?.kind === "copy" && source && <LlmDialog title={t("settings.connections.copyConnection")} icon="copy"
      busy={busy} issue={issue} onClose={() => cancel(!!copyName.trim())} disabled={!copyName.trim()}
      submitLabel={t("settings.connections.createCopy")}
      onSubmit={() => void change(async () => (await connectionRequest<{ id: string }>(userId, path + "/copy", "POST",
        { name: copyName.trim() })).id)}>
      <strong>{source.name}</strong>
      <label>{t("settings.connections.newName")}<input data-focus value={copyName} onChange={e => setCopyName(e.target.value)} /></label>
      <small>{t("settings.connections.copyKey")}</small>
    </LlmDialog>}
  </section>;
}
