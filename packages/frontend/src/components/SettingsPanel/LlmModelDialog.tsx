import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { LlmConnection, LlmModel } from "@knowledge-world/shared";
import type { PublicLlmConnection } from "../../services/api/llm-connections.js";
import { ModelAction, ModelIcon } from "../ModelIcon.js";
import { editableConnection, modelForId, replaceModel } from "./llm-drafts.js";
import { useModelList, useModelSuggestions, withSuggestions } from "./llm-probes.js";
import { LlmDialog } from "./LlmDialog.js";
import { LlmModelFields } from "./LlmModelFields.js";
import { ModelProxyFields } from "./LlmProxyFields.js";
import { ProviderMark } from "./ProviderMark.js";

export interface ModelTask {
  kind: "add" | "edit" | "copy";
  row?: LlmModel;
}

interface ModelProps {
  userId: string;
  source: PublicLlmConnection;
  task: ModelTask;
  busy: boolean;
  issue: string;
  onClose: (dirty: boolean) => void;
  onSave: (value: LlmConnection, highlight: string[]) => void;
}

export function LlmModelDialog({ userId, source, task, busy, issue, onClose, onSave }: ModelProps) {
  const { t } = useTranslation();
  const editing = task.kind === "edit";
  const template = task.row ?? source.models.find(m => m.model === source.default_model) ?? source.models[0];
  const [draft, setDraft] = useState<LlmModel>(() => {
    const next = { ...template, model: editing ? template.model : "" };
    if (task.kind === "add") delete next.proxy_url;
    return next;
  });
  const [manual, setManual] = useState(task.kind !== "add");
  const [selected, setSelected] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [makeDefault, setMakeDefault] = useState(false);
  const [dirty, setDirty] = useState(false);
  const { list, error, loading, refresh } = useModelList(userId, source, source.id);
  useEffect(() => {
    if (task.kind !== "add") return;
    const timer = setTimeout(() => void refresh(), 0);
    return () => clearTimeout(timer);
  }, [task.kind]);

  const id = draft.model.trim();
  const suggestions = useModelSuggestions(userId, source, manual ? id : "");
  const row = modelForId(withSuggestions(draft, suggestions, source.protocol), id, source.protocol);
  const existing = new Set(source.models.map(item => item.model));
  const duplicate = existing.has(id) && !(editing && template.model === id);
  const found = list?.filter(name => name.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => Number(existing.has(a)) - Number(existing.has(b)));

  function submit() {
    const connection = editableConnection(source);
    const additions = manual ? [row] : selected.map(name => modelForId(draft, name, source.protocol));
    const next = editing ? replaceModel(connection, source.models.indexOf(template), row)
      : { ...connection, models: [...source.models, ...additions] };
    if (manual && makeDefault) next.default_model = row.model;
    onSave(next, additions.map(item => item.model));
  }
  const title = editing ? t("settings.connections.editModel")
    : task.kind === "copy" ? t("settings.connections.copyParams") : t("settings.connections.addModel");
  const label = manual ? t("settings.connections.addModel") : selected.length
    ? t("settings.connections.addCount", { count: selected.length }) : t("settings.connections.addSelected");
  const fields = <LlmModelFields protocol={source.protocol} model={manual ? row : draft}
    onPatch={patch => { setDirty(true); setDraft({ ...draft, ...patch }); }} />;
  const proxyFields = <ModelProxyFields proxy={source.proxy} value={draft.proxy_url}
    onChange={proxy_url => { setDirty(true); setDraft({ ...draft, proxy_url }); }} />;

  return <LlmDialog title={title} icon="chip" busy={busy} issue={issue}
    onClose={() => onClose(dirty || selected.length > 0)} onSubmit={submit}
    submitLabel={editing ? t("common.save") : label}
    disabled={draft.proxy_url === "" || (manual ? !id || duplicate : !selected.length)}>
    <div className="llm-row">
      <ProviderMark provider={source.provider} />
      <div className="llm-fill"><strong>{source.name}</strong><small>{source.base_url}</small></div>
    </div>
    {!editing && template && <small className="llm-inherit"><ModelIcon name="copy" />
      {t("settings.connections.inherit", { model: template.model })}</small>}
    {task.kind === "add" && <div className="llm-switch">
      <ModelAction label={t("settings.connections.fromList")} icon="layers" aria-pressed={!manual} onClick={() => setManual(false)} />
      <ModelAction label={t("settings.connections.manual")} icon="edit" aria-pressed={manual} onClick={() => setManual(true)} />
    </div>}
    {manual ? <>
      <label>{t("settings.connections.id")}
        <input data-focus autoFocus spellCheck={false} autoComplete="off" value={draft.model}
          onChange={e => { setDirty(true); setDraft({ ...draft, model: e.target.value }); }} />
      </label>
      {duplicate && <small role="alert">{t("settings.connections.duplicateModel")}</small>}
      {proxyFields}
      {task.kind === "add" ? <details><summary>{t("settings.modelParams")}</summary>
        <div className="llm-fields">{fields}</div></details> : <div className="llm-fields">{fields}</div>}
      {(!editing || template.model !== source.default_model) &&
        <label className="llm-check"><input type="checkbox" checked={makeDefault}
          onChange={e => { setDirty(true); setMakeDefault(e.target.checked); }} />{t("settings.connections.makeDefault")}</label>}
    </> : <>
      <div className="llm-row">
        <input type="search" data-focus aria-label={t("settings.connections.search")} placeholder={t("settings.connections.search")}
          value={query} onChange={e => setQuery(e.target.value)} />
        <button type="button" disabled={loading} onClick={() => void refresh()}>
          {loading ? t("settings.connections.loading") : t("settings.connections.list")}
        </button>
      </div>
      {error && <small role="status">{error} · {t("settings.connections.manualFallback")}</small>}
      {!!found?.length && <div className="llm-choices">
        {found.map(name => <label key={name} className="llm-check">
          <input type="checkbox" aria-label={name} disabled={existing.has(name)} checked={existing.has(name) || selected.includes(name)}
            onChange={e => setSelected(e.target.checked ? [...selected, name] : selected.filter(item => item !== name))} />
          <span className="llm-fill">{name}</span>
          {existing.has(name) && <small>{t("settings.connections.added")}</small>}
        </label>)}
      </div>}
      {found?.length === 0 && (query.trim() ? <button type="button" className="llm-flat" onClick={() => {
        setDraft({ ...draft, model: query.trim() }); setManual(true); setDirty(true);
      }}>{t("settings.connections.useId", { id: query.trim() })}</button> : <small>{t("settings.fetchModelsEmpty")}</small>)}
      {proxyFields}
      <details><summary>{t("settings.modelParams")}</summary>
        <div className="llm-fields">{fields}</div>
      </details>
    </>}
  </LlmDialog>;
}
