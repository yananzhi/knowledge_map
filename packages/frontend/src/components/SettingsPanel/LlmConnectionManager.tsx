import { useEffect, useRef, useState } from "react";
import type { ChangeEvent, FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { LLMConfigFileSchema, LlmConnectionFileSchema, LlmConnectionSchema, connectionModel, upgradeLlmConnectionFile, type LlmConnection, type LlmModel } from "@knowledge-world/shared";
import { LLM_PRESETS, type LLMPreset } from "../../data/llm-presets.js";
import { connectionProbe, connectionRequest, modelMetadataRequest, type LlmConnectionsResponse, type PublicLlmConnection } from "../../services/api/llm-connections.js";
import { LlmModelFields } from "./LlmModelFields.js";
import { LlmConnectionCard } from "./LlmConnectionCard.js";
import { ModelAction, ModelIcon } from "../ModelIcon.js";
import "./LlmConnectionManager.css";

type Editor = { id?: string; hasKey?: boolean; value: LlmConnection };
type ModelEdit = { index?: number; value: LlmModel };
type Target = { configId?: string; add?: boolean };
const empty: LlmConnection = { name: "", base_url: "", provider: "custom", protocol: "openai", default_model: "", models: [] };

function fromPublic({ id, has_api_key, ...value }: PublicLlmConnection): Editor {
  return { id, hasKey: has_api_key, value };
}

function fromPreset(preset: LLMPreset): LlmConnection {
  const { model, max_tokens, proxy_url, ...connection } = preset.config;
  return {
    ...connection, name: preset.configName, default_model: model,
    models: [{ model, max_tokens, ...(proxy_url !== undefined ? { proxy_url } : {}) }],
  };
}

function resultKey(configId: string | undefined, model: string): string {
  return `${configId ?? "draft"}:${model}`;
}

export function LlmConnectionManager({ userId, onChanged, target, onReturn, onDirtyChange }: {
  userId: string; onChanged: () => void; target?: Target; onReturn?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useTranslation();
  const label = (key: string, fallback: string) => t(`settings.connections.${key}`, { defaultValue: fallback });
  const [state, setState] = useState<LlmConnectionsResponse>();
  const [editor, setEditor] = useState<Editor>();
  const [copy, setCopy] = useState<{ source: PublicLlmConnection; name: string }>();
  const [picker, setPicker] = useState(false);
  const [modelEdit, setModelEdit] = useState<ModelEdit>();
  const [candidates, setCandidates] = useState<string[]>([]);
  const [chosen, setChosen] = useState<string[]>([]);
  const [pickerProxyUrl, setPickerProxyUrl] = useState("");
  const [query, setQuery] = useState("");
  const [details, setDetails] = useState(false);
  const [presets, setPresets] = useState(false);
  const [busy, setBusy] = useState(false);
  const [listing, setListing] = useState(false);
  const [modelResult, setModelResult] = useState<Record<string, string>>({});
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [problem, setProblem] = useState("");
  const [listMessage, setListMessage] = useState("");
  const probeEpoch = useRef(0);
  const initialEditor = useRef<LlmConnection | undefined>(undefined);
  const inputFile = useRef<HTMLInputElement>(null);
  const dirty = Boolean(modelEdit || copy?.name.trim()
    || (editor && JSON.stringify(editor.value) !== JSON.stringify(initialEditor.current)));
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
  async function load() {
    const value = await connectionRequest<LlmConnectionsResponse>(userId);
    setState(value);
    return value;
  }
  function invalidateProbes() {
    probeEpoch.current++;
    setListing(false);
    setCandidates([]);
    setChosen([]);
    setListMessage("");
    setModelResult({});
  }
  function open(value: Editor, add = false, showConnection = !value.id) {
    invalidateProbes();
    setOpenMenu(null);
    setProblem("");
    initialEditor.current = value.value;
    setEditor(value);
    setDetails(showConnection);
    setPicker(add);
    setPickerProxyUrl("");
    setModelEdit(undefined);
    setQuery("");
    setPresets(false);
  }
  useEffect(() => {
    let current = true;
    connectionRequest<LlmConnectionsResponse>(userId).then(value => {
      if (!current) return;
      setState(value);
      const connection = value.connections.find(item => item.id === target?.configId);
      if (connection) open(fromPublic(connection), true, false);
      else if (target?.add && value.connections.length === 0) setPresets(true);
    }).catch((error: unknown) => { if (current) setProblem(errorText(error)); });
    return () => { current = false; probeEpoch.current++; };
  }, [userId, target]);

  // 编辑模型参数时按模型 ID 尽力匹配默认元数据（静默失败，不打扰用户）。
  // 只填空字段，不覆盖用户已填的值；切换模型 ID 时取消上一次请求。
  const metadataEpoch = useRef(0);
  useEffect(() => {
    const modelId = modelEdit?.value.model.trim();
    if (!modelId) return;
    const epoch = ++metadataEpoch.current;
    const timer = setTimeout(() => {
      modelMetadataRequest(userId, modelId, {
        base_url: editor?.value.base_url, provider: editor?.value.provider, protocol: editor?.value.protocol,
      }).then(metadata => {
        if (epoch !== metadataEpoch.current) return;
        setModelEdit(current => {
          if (!current || current.value.model.trim() !== modelId) return current;
          const next = { ...current.value };
          let changed = false;
          if (next.context_window_tokens === undefined && metadata.context_window_tokens !== undefined) {
            next.context_window_tokens = metadata.context_window_tokens;
            changed = true;
          }
          const context = next.context_window_tokens;
          if (next.max_tokens === undefined && metadata.max_tokens !== undefined
            && (context === undefined || metadata.max_tokens < context)) {
            next.max_tokens = metadata.max_tokens;
            changed = true;
          }
          if (next.vision === undefined && metadata.vision !== undefined) {
            next.vision = metadata.vision;
            changed = true;
          }
          return changed ? { ...current, value: next } : current;
        });
      }).catch(() => { /* 匹配失败/无网络时静默忽略 */ });
    }, 300);
    return () => {
      clearTimeout(timer);
      metadataEpoch.current++;
    };
  }, [userId, modelEdit?.value.model, editor?.value.base_url, editor?.value.provider, editor?.value.protocol]);

  function setValue(value: LlmConnection) {
    setEditor(current => current ? { ...current, value } : current);
  }
  function changeConnection(value: LlmConnection) {
    invalidateProbes();
    setValue(value);
  }
  function addModels(rows: LlmModel[]) {
    setEditor(current => {
      if (!current) return current;
      const { value } = current;
      const models = [...value.models, ...rows.filter(row => !value.models.some(existing => existing.model === row.model))];
      const default_model = value.models.length === 0 ? models[0]?.model ?? "" : value.default_model;
      return { ...current, value: { ...value, models, default_model } };
    });
    setChosen([]);
    setModelEdit(undefined);
    setPicker(false);
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!editor || busy) return;
    const result = LlmConnectionSchema.safeParse(editor.value);
    if (!result.success) { setProblem(result.error.issues.map(item => item.message).join(" · ")); return; }
    setBusy(true);
    setProblem("");
    try {
      const suffix = editor.id ? `/${encodeURIComponent(editor.id)}` : "";
      await connectionRequest(userId, suffix, editor.id ? "PUT" : "POST", result.data);
      await load();
      setEditor(undefined);
      onChanged();
      if (target) onReturn?.();
    } catch (error) { setProblem(errorText(error)); }
    finally { setBusy(false); }
  }
  async function listModels() {
    if (!editor || listing) return;
    const epoch = probeEpoch.current;
    const { value, id } = editor;
    setListing(true);
    setListMessage("");
    try {
      const result = await connectionProbe<{ ok: boolean; models?: string[]; error?: string }>(userId, "list-models", {
        protocol: value.protocol, base_url: value.base_url, provider: value.provider,
        proxy_url: pickerProxyUrl.trim() || undefined, api_key: value.api_key || undefined, use_config_id: id,
      });
      if (epoch !== probeEpoch.current) return;
      if (!result.ok) throw new Error(result.error);
      setCandidates([...new Set(result.models ?? [])]);
      setListMessage(label("candidates", "Model list loaded"));
    } catch (error) {
      if (epoch === probeEpoch.current) setListMessage(`${errorText(error)} · ${label("manualFallback", "You can still enter a model ID manually.")}`);
    } finally {
      if (epoch === probeEpoch.current) setListing(false);
    }
  }
  async function testModel(connection: LlmConnection, model: string, configId?: string) {
    const epoch = probeEpoch.current;
    const key = resultKey(configId, model);
    const setResult = (text: string) => {
      if (epoch === probeEpoch.current) setModelResult(current => ({ ...current, [key]: text }));
    };
    setResult(label("testing", "Testing…"));
    try {
      const payload = connectionModel(connection, model);
      const result = await connectionProbe<{ ok: boolean; error?: string }>(userId, "test-llm", { ...payload, use_config_id: configId });
      if (!result.ok) throw new Error(result.error);
      setResult(label("passed", "Test passed"));
    } catch (error) { setResult(errorText(error)); }
  }
  async function changeList(suffix: string, method: string, data?: Record<string, unknown>) {
    setBusy(true);
    setProblem("");
    try {
      await connectionRequest(userId, suffix, method, data);
      const next = await load();
      onChanged();
      return next;
    } catch (error) { setProblem(errorText(error)); return undefined; }
    finally { setBusy(false); }
  }
  async function setCardDefault(source: PublicLlmConnection, model: string) {
    if (source.default_model === model) return;
    const connection = fromPublic(source).value;
    await changeList(`/${encodeURIComponent(source.id)}`, "PUT", { ...connection, default_model: model });
  }
  async function removeCardModel(source: PublicLlmConnection, row: LlmModel) {
    if (source.models.length <= 1) return;
    if (!window.confirm(label("removePrompt", "Remove model? Chats using it will follow the global default."))) return;
    const connection = fromPublic(source).value;
    const models = source.models.filter(item => item.model !== row.model);
    const default_model = source.default_model === row.model ? models[0]?.model ?? "" : source.default_model;
    setModelResult(current => {
      const next = { ...current };
      delete next[resultKey(source.id, row.model)];
      return next;
    });
    await changeList(`/${encodeURIComponent(source.id)}`, "PUT", { ...connection, models, default_model });
  }
  function editCardModel(source: PublicLlmConnection, row: LlmModel) {
    open(fromPublic(source));
    setModelEdit({ index: source.models.findIndex(item => item.model === row.model), value: { ...row } });
  }
  function copyCardParams(source: PublicLlmConnection, row: LlmModel) {
    open(fromPublic(source));
    setModelEdit({ value: { ...row, model: "" } });
  }
  async function importFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const payload: unknown = JSON.parse(await file.text());
      const current = LlmConnectionFileSchema.safeParse(upgradeLlmConnectionFile(payload));
      if (current.success) {
        open({ value: { ...current.data.config, name: current.data.name, api_key: undefined } });
        return;
      }
      const legacy = LLMConfigFileSchema.parse(payload);
      const { model, max_tokens, thinking_mode, thinking_budget, thinking_effort, vision, proxy_url, ...connection } = legacy.config;
      open({ value: { ...connection, name: legacy.name, api_key: undefined, default_model: model,
        models: [{
          model, max_tokens, thinking_mode, thinking_budget, thinking_effort, vision,
          ...(proxy_url !== undefined ? { proxy_url } : {}),
        }] } });
    } catch (error) { setProblem(errorText(error)); }
  }
  async function exportFile(source: PublicLlmConnection) {
    try {
      const result = await connectionRequest(userId, `/${encodeURIComponent(source.id)}/export`);
      const url = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: "application/json" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${source.name.replace(/[<>:"/\\|?*]/g, "_")}.kw-llm.json`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { setProblem(errorText(error)); }
  }

  const value = editor?.value;
  const found = candidates.filter(model => model.toLowerCase().includes(query.toLowerCase()));
  const duplicate = modelEdit && value?.models.some((row, index) => index !== modelEdit.index && row.model === modelEdit.value.model.trim());
  const protocolHint = value?.protocol === "google" ? "https://generativelanguage.googleapis.com" : value?.protocol === "anthropic" ? "https://api.anthropic.com" : "https://gateway.example/v1";
  if (state?.migration_error) {
    return <section className="kw-llm-connections" aria-label={label("title", "LLM configurations")}>
      <p role="alert">{label("migrationError", "Existing settings could not be upgraded. You can still use previously configured models.")}</p>
      {state.connections.map(connection => <div key={connection.id}>{connection.name} · {connection.default_model}</div>)}
    </section>;
  }
  return <section className="kw-llm-connections" aria-label={label("title", "LLM configurations")}>
    {problem && <p role="alert">{problem}</p>}
    {copy ? <form onSubmit={async event => {
      event.preventDefault();
      const next = await changeList(`/${encodeURIComponent(copy.source.id)}/copy`, "POST", { name: copy.name.trim() });
      const created = next?.connections.find(item => item.name === copy.name.trim());
      if (created) { setCopy(undefined); open(fromPublic(created)); }
    }}>
      <header className="kw-editor-title"><span className="kw-connection-symbol"><ModelIcon name="copy" size={20} /></span>
        <div><strong>{label("copyConnection", "Copy configuration")}</strong><small>{copy.source.name}</small></div></header>
      <label>{label("newName", "New configuration name")}<input autoFocus value={copy.name} onChange={event => setCopy({ ...copy, name: event.target.value })} /></label>
      <small className="kw-key-note"><ModelIcon name="key" />{label("copyKey", "The copy includes the API Key and all models.")}</small>
      <div className="kw-llm-actions"><button type="button" onClick={() => setCopy(undefined)}>{t("common.cancel")}</button>
        <button className="kw-primary" disabled={busy || !copy.name.trim()}>{label("createCopy", "Create copy")}</button></div>
    </form> : value ? <form onSubmit={save}>
      <header className="kw-editor-title">
        <span className="kw-connection-symbol"><ModelIcon name="server" size={20} /></span>
        <div className="kw-connection-identity"><strong>{value.name || label("new", "New LLM configuration")}</strong>
          <small title={value.base_url}>{value.base_url || value.protocol}</small></div>
        {editor?.hasKey && <span className="kw-seat-capability" role="img" title={label("savedKey", "API key saved")} aria-label={label("savedKey", "API key saved")}><ModelIcon name="key" /></span>}
        <ModelAction icon="sliders" compact aria-expanded={details} label={label("editConnection", "Edit connection")} onClick={() => setDetails(!details)} />
      </header>
      {details && <div className="kw-llm-surface kw-fields">
        <label>{label("name", "Configuration name")}<input value={value.name} onChange={event => setValue({ ...value, name: event.target.value })} /></label>
        <label>{t("settings.baseUrl")}<input placeholder={protocolHint} value={value.base_url}
          onChange={event => changeConnection({ ...value, base_url: event.target.value })}
          onBlur={() => {
            if (value.name) return;
            try { setValue({ ...value, name: new URL(value.base_url).hostname }); }
            catch { /* Incomplete address, user can finish typing. */ }
          }} /></label>
        {/\/(?:chat\/completions|responses|messages)\/?$/.test(value.base_url) && <small>{label("baseHint", "Use the API base URL without the complete request path.")}</small>}
        <label>{label("protocol", "Protocol")}<select value={value.protocol} onChange={event => {
          const protocol = event.target.value;
          if (protocol === "openai" || protocol === "openai-responses" || protocol === "anthropic" || protocol === "google") changeConnection({ ...value, protocol });
        }}><option value="openai">OpenAI</option><option value="openai-responses">OpenAI Responses</option><option value="anthropic">Anthropic</option><option value="google">Google</option></select></label>
        <details><summary>{label("advanced", "Advanced connection settings")}</summary>
          {value.protocol === "openai-responses" && <label><input type="checkbox" checked={value.openai_store === false} onChange={event => changeConnection({ ...value, openai_store: event.target.checked ? false : undefined })} />{label("stateless", "Stateless Responses requests")}</label>}
        </details>
      </div>}
      {(details || !editor?.hasKey) && <label>{t("settings.apiKey")}<input autoFocus={!editor?.id} type="password" value={value.api_key ?? ""} placeholder={editor?.hasKey ? label("keepKey", "Leave blank to keep the saved key") : ""} onChange={event => changeConnection({ ...value, api_key: event.target.value || undefined })} /></label>}
      <div className="kw-section-heading"><strong><ModelIcon name="layers" />{t("chat.modelSeat.modelSection")} <small>{value.models.length}</small></strong>
        <ModelAction icon="plus" aria-expanded={picker} label={label("addModel", "Add model")} onClick={() => { setModelEdit(undefined); setPicker(!picker); }} />
      </div>
      {value.models.map((row, index) => <div className="kw-llm-row kw-model-entry" key={row.model}>
        <label className="kw-default-choice" title={label("defaultModel", "Default model")}><input type="radio" name="kw-default-llm-model" checked={value.default_model === row.model} onChange={() => setValue({ ...value, default_model: row.model })} /><span>{row.model}</span></label>
        <div className="kw-llm-actions">
          <ModelAction compact icon="pulse" label={label("test", "Test")} onClick={() => void testModel(value, row.model, editor?.id)} />
          <ModelAction className="kw-row-main-action" icon="sliders" label={label("parameters", "Parameters")} onClick={() => { setPicker(false); setModelEdit({ index, value: { ...row } }); }} />
          <ModelAction className="kw-row-main-action" icon="copy" label={label("copyParams", "Copy parameters")} onClick={() => { setPicker(false); setModelEdit({ value: { ...row, model: "" } }); }} />
          <ModelAction compact icon="trash" className="danger" label={label("remove", "Remove")} disabled={value.models.length === 1} onClick={() => {
            if (editor?.id && !window.confirm(label("removePrompt", "Remove model? Chats using it will follow the global default."))) return;
            const models = value.models.filter(item => item.model !== row.model);
            setValue({ ...value, models, default_model: value.default_model === row.model ? "" : value.default_model });
            setModelEdit(undefined);
          }} />
        </div>
        {modelResult[resultKey(editor?.id, row.model)] && <small role="status">{modelResult[resultKey(editor?.id, row.model)]}</small>}
      </div>)}
      {picker && <div className="kw-llm-row">
        <label>{label("proxy", "Proxy URL")}<input type="text" spellCheck={false} autoComplete="off" placeholder="http://127.0.0.1:7890"
          value={pickerProxyUrl} onChange={event => setPickerProxyUrl(event.target.value)} /></label>
        <div className="kw-llm-actions">
          <button type="button" disabled={listing || !value.base_url.trim()} onClick={() => void listModels()}>{listing ? label("loading", "Loading…") : label("list", "Fetch model list")}</button>
          <button type="button" onClick={() => { setPicker(false); setModelEdit({ value: { model: "", ...(pickerProxyUrl.trim() ? { proxy_url: pickerProxyUrl.trim() } : {}) } }); }}>{label("manual", "Enter model ID")}</button>
        </div>
        {listMessage && <small role="status">{listMessage}</small>}
        {candidates.length > 0 && <>
          <input type="search" aria-label={label("search", "Search models")} value={query} onChange={event => setQuery(event.target.value)} />
          <div className="kw-llm-candidates">{found.map(model => {
            const added = value.models.some(row => row.model === model);
            return <label key={model}><input type="checkbox" disabled={added} checked={added || chosen.includes(model)}
              onChange={event => setChosen(current => event.target.checked ? [...current, model] : current.filter(item => item !== model))} />{model}</label>;
          })}</div>
          <button type="button" disabled={!chosen.length} onClick={() => addModels(chosen.map(model => ({ model, ...(pickerProxyUrl.trim() ? { proxy_url: pickerProxyUrl.trim() } : {}) })))}>{label("addSelected", "Add selected models")} ({chosen.length})</button>
        </>}
      </div>}
      {modelEdit && <div className="kw-llm-surface kw-model-editor"><strong className="kw-panel-caption"><ModelIcon name="sliders" />{label("parameters", "Parameters")}</strong>
        <label>{label("id", "Model ID")}<input autoFocus list="kw-llm-model-candidates" value={modelEdit.value.model}
          onChange={event => setModelEdit({ ...modelEdit, value: { ...modelEdit.value, model: event.target.value } })} /></label>
        <datalist id="kw-llm-model-candidates">{candidates.map(model => <option key={model} value={model} />)}</datalist>
        {duplicate && <small role="alert">{label("duplicateModel", "This model already exists")}</small>}
        <div className="kw-fields"><LlmModelFields model={modelEdit.value} protocol={value.protocol} onChange={model => setModelEdit({ ...modelEdit, value: model })} /></div>
        <div className="kw-llm-actions"><button type="button" onClick={() => setModelEdit(undefined)}>{t("common.cancel")}</button>
          <button type="button" className="kw-primary" disabled={!modelEdit.value.model.trim() || !!duplicate} onClick={() => {
            const row = { ...modelEdit.value, model: modelEdit.value.model.trim() };
            const index = modelEdit.index;
            if (index === undefined) { addModels([row]); return; }
            invalidateProbes();
            setValue({ ...value, models: value.models.map((old, position) => position === index ? row : old),
              default_model: value.default_model === value.models[index].model ? row.model : value.default_model });
            setModelEdit(undefined);
          }}>{label("applyModel", "Apply model parameters")}</button></div>
      </div>}
      {!value.default_model && value.models.length > 0 && <small role="status">{label("chooseDefault", "Choose a default model before saving.")}</small>}
      <div className="kw-llm-actions kw-llm-form-footer">
        <button type="button" disabled={busy} onClick={() => {
          if (dirty && !window.confirm(label("discard", "Discard unsaved changes?"))) return;
          setEditor(undefined);
          setProblem("");
          invalidateProbes();
        }}>{t("common.cancel")}</button>
        <button className="kw-primary" disabled={busy || !!modelEdit || !value.default_model}>{t("common.save")}</button>
      </div>
    </form> : <>
      {!state && !problem && <small role="status">{label("loading", "Loading…")}</small>}
      <div className="kw-library-tools">
        <ModelAction className="kw-primary" icon="plus" label={t("settings.addLlmConfig")} aria-expanded={presets} onClick={() => setPresets(!presets)} />
        <ModelAction icon="upload" compact label={t("settings.importFromFile")} onClick={() => inputFile.current?.click()} />
      </div>
      {presets && <div className="kw-preset-grid">
        {LLM_PRESETS.map(preset => <button type="button" key={preset.id} onClick={() => open({ value: fromPreset(preset) }, false, false)}>
          <span aria-hidden="true" className="kw-preset-mark">{preset.configName.slice(0, 1)}</span>{t(preset.nameKey)}</button>)}
        <ModelAction icon="globe" label={label("custom", "Custom endpoint")} onClick={() => open({ value: empty }, true)} />
      </div>}
      {state?.connections.map(source => <LlmConnectionCard key={source.id} source={source} busy={busy} active={source.id === state.active_llm}
        menuOpen={openMenu === source.id}
        onMenuToggle={() => setOpenMenu(current => current === source.id ? null : source.id)}
        onMenuClose={() => setOpenMenu(current => current === source.id ? null : current)}
        edit={() => open(fromPublic(source))} add={() => open(fromPublic(source), true, false)}
        copy={() => { setOpenMenu(null); setProblem(""); setCopy({ source, name: "" }); }}
        download={() => void exportFile(source)}
        toggleDefault={() => void changeList("/active", "PUT", { id: source.id === state.active_llm ? null : source.id })}
        remove={() => { if (window.confirm(label("deletePrompt", "Delete this LLM configuration?"))) void changeList(`/${encodeURIComponent(source.id)}`, "DELETE"); }}
        setDefaultModel={model => void setCardDefault(source, model)}
        testModel={model => void testModel(fromPublic(source).value, model, source.id)}
        editModel={row => editCardModel(source, row)}
        copyParams={row => copyCardParams(source, row)}
        removeModel={row => void removeCardModel(source, row)}
        testResult={model => modelResult[resultKey(source.id, model)]} />)}
      <input hidden type="file" accept=".json" ref={inputFile} onChange={event => void importFile(event)} />
    </>}
  </section>;
}
