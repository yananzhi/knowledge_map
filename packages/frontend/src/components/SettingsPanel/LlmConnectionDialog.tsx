import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { LlmConnection } from "@knowledge-world/shared";
import { LLM_PRESETS, type LLMPreset } from "../../data/llm-presets.js";
import { ModelAction } from "../ModelIcon.js";
import { LlmDialog } from "./LlmDialog.js";
import { LlmModelFields } from "./LlmModelFields.js";
import { ConnectionProxyFields, ModelProxyFields } from "./LlmProxyFields.js";
import { ModelIdCombobox } from "./ModelIdCombobox.js";
import { ProviderMark } from "./ProviderMark.js";
import { modelForId, presetConnection, replaceModel } from "./llm-drafts.js";
import { errorText, testModel, useModelList, useModelSuggestions, withSuggestions } from "./llm-probes.js";

interface Props {
  userId: string;
  initial?: LlmConnection;
  id?: string;
  first: boolean;
  busy: boolean;
  issue: string;
  names: string[];
  onClose: (dirty: boolean) => void;
  onSave: (connection: LlmConnection, activate: boolean) => void;
}

export function LlmConnectionDialog({ userId, initial, id, first, busy, issue, names, onClose, onSave }: Props) {
  const { t } = useTranslation();
  const drafts = useRef(new Map<string, LlmConnection>());
  const [draft, setDraft] = useState(initial);
  const [dirty, setDirty] = useState(false);
  const [activate, setActivate] = useState(first);
  const [visible, setVisible] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState("");
  const probe = useRef(0);
  const index = draft?.models.findIndex(row => row.model === draft.default_model) ?? 0;
  const model = draft?.models[index];
  const source = draft ?? presetConnection();
  const { list, loading, error, refresh } = useModelList(userId, source, id);
  const suggestions = useModelSuggestions(userId, source, initial ? "" : model?.model.trim() ?? "");
  const title = id ? t("settings.editLlmConfig") : t("settings.addLlmConfig");
  const close = () => onClose(dirty);

  function choose(preset?: LLMPreset) {
    const value = presetConnection(preset);
    const name = value.name;
    for (let n = 2; names.includes(value.name); n++) value.name = name + " " + n;
    setDraft(drafts.current.get(value.provider) ?? value);
    setVisible(false);
  }
  function update(value: LlmConnection) {
    setDraft(value);
    setDirty(true);
    probe.current++;
    setTesting(false);
    setResult("");
  }
  async function test(value: LlmConnection) {
    const token = ++probe.current;
    setTesting(true);
    setResult("");
    try {
      await testModel(userId, value, id);
      if (token === probe.current) setResult(t("settings.connections.passed"));
    } catch (err) {
      if (token === probe.current) setResult(errorText(err));
    } finally {
      if (token === probe.current) setTesting(false);
    }
  }

  if (!draft || !model) return <LlmDialog key="presets" title={title} icon="server" onClose={close}
    footer={<small>{t("settings.connections.stepOne")}</small>}>
    <strong>{t("settings.selectProvider")}</strong>
    <div className="llm-catalog">
      {LLM_PRESETS.map(preset => <button type="button" key={preset.id} onClick={() => choose(preset)}>
        <ProviderMark provider={preset.config.provider} />
        <span>{t(preset.nameKey)}<small>{preset.config.protocol}</small></span>
      </button>)}
      <button type="button" onClick={() => choose()}><ProviderMark provider="custom" />{t("settings.connections.custom")}</button>
    </div>
  </LlmDialog>;

  const provider = LLM_PRESETS.find(preset => preset.config.provider === draft.provider);
  const isPreset = !!provider;
  const details = <>
    <label>{t("settings.baseUrl")}<input value={draft.base_url} placeholder="https://gateway.example/v1" spellCheck={false}
      onChange={e => update({ ...draft, base_url: e.target.value })}
      onBlur={() => {
        if (!draft.name && URL.canParse(draft.base_url)) update({ ...draft, name: new URL(draft.base_url).hostname });
      }} /></label>
    {/\/(?:chat\/completions|responses|messages)\/?$/.test(draft.base_url) && <small>{t("settings.connections.baseHint")}</small>}
    <label>{t("settings.connections.protocol")}<select value={draft.protocol} onChange={e => {
      const protocol = e.target.value;
      if (protocol === "openai" || protocol === "openai-responses" || protocol === "anthropic" || protocol === "google") {
        update({ ...draft, protocol });
      }
    }}>
      <option value="openai">OpenAI</option><option value="openai-responses">OpenAI Responses</option>
      <option value="anthropic">Anthropic</option><option value="google">Google</option>
    </select></label>
    {draft.protocol === "openai-responses" && <label className="llm-check"><input type="checkbox" checked={draft.openai_store === false}
      onChange={e => update({ ...draft, openai_store: e.target.checked ? false : undefined })} />{t("settings.connections.stateless")}</label>}
  </>;
  const suggested = withSuggestions(model, suggestions, draft.protocol);
  const connection = { ...draft, base_url: draft.base_url.trim(), api_key: draft.api_key?.trim() || undefined,
    default_model: draft.default_model.trim(), models: draft.models.map((row, i) =>
      modelForId(i === index ? suggested : row, row.model, draft.protocol)) };
  if (!connection.proxy?.enabled && !connection.proxy?.url) delete connection.proxy;
  const incomplete = draft.proxy?.enabled && !draft.proxy.url;
  const invalidModel = model.proxy_url === "";
  const probeReady = !!connection.base_url && (!!id || !!connection.api_key);

  return <LlmDialog key="form" title={title} icon={id ? "edit" : "server"} onClose={close} busy={busy} issue={issue}
    submitLabel={id ? t("common.save") : t("settings.connections.create")}
    disabled={incomplete || invalidModel}
    onSubmit={() => onSave(connection, activate)}
    footer={<ModelAction className="llm-flat" label={testing ? t("settings.connections.testing") : t("settings.testConnectivity")}
      icon="pulse" disabled={testing || !probeReady || !connection.default_model || busy || invalidModel ||
        (incomplete && draft.proxy?.for_models && model.proxy_url === undefined)} onClick={() => void test(connection)} />}>
    <div className="llm-row">
      <ProviderMark provider={draft.provider} />
      <div className="llm-fill"><strong>{initial ? initial.name : isPreset
        ? t(provider.nameKey)
        : t("settings.connections.custom")}</strong>
        {!initial && <small>{t("settings.connections.stepTwo")}</small>}</div>
      {!initial && <button type="button" className="llm-flat" disabled={busy} onClick={() => {
        drafts.current.set(draft.provider, draft);
        probe.current++;
        setResult("");
        setTesting(false);
        setDraft(undefined);
      }}>{t("settings.connections.changeProvider")}</button>}
    </div>
    <label>{t("settings.connections.name")}<input data-focus={!isPreset || !!id ? "" : undefined} value={draft.name}
      onChange={e => update({ ...draft, name: e.target.value })} /></label>
    <label>{t("settings.apiKey")}
      <span className="llm-row">
        <input type={visible ? "text" : "password"} autoComplete="off" data-focus={isPreset && !id ? "" : undefined}
          value={draft.api_key ?? ""} placeholder={id ? t("settings.connections.keepKey") : "sk-..."}
          onChange={e => update({ ...draft, api_key: e.target.value || undefined })} />
        <button type="button" className="llm-flat" onClick={() => setVisible(!visible)}>{t(visible ? "settings.connections.hide" : "settings.connections.reveal")}</button>
      </span>
    </label>
    {isPreset && !initial ? <details><summary>{t("settings.connections.advanced")} · {draft.protocol}</summary>{details}</details> : details}
    <ConnectionProxyFields proxy={draft.proxy} onChange={proxy => update({ ...draft, proxy })} />
    {!id && <>
      {draft.models.length > 1 && <label>{t("settings.connections.defaultModel")}
        <select value={draft.default_model} onChange={e => {
          update({ ...draft, default_model: e.target.value });
        }}>{draft.models.map((m, i) => <option key={i}>{m.model}</option>)}</select></label>}
      <div className="llm-row">
        <ModelIdCombobox
          label={t("settings.connections.firstModel")}
          value={model.model}
          options={list ?? []}
          onChange={(nextModel) => update(replaceModel(draft, index, { ...model, model: nextModel }))}
        />
        <button type="button" className="llm-align-end" disabled={loading || !probeReady || (incomplete && draft.proxy?.for_list)} onClick={() => void refresh()}>
          {loading ? t("settings.connections.loading") : t("settings.connections.list")}</button>
      </div>
      {error && <small>{error}</small>}
      {list && <small>{list.length ? t("settings.fetchModelsSuccess", { count: list.length }) : t("settings.fetchModelsEmpty")}</small>}
      <ModelProxyFields key={index} proxy={draft.proxy} value={model.proxy_url}
        onChange={proxy_url => update(replaceModel(draft, index, { ...model, proxy_url }))} />
      <details><summary>{t("settings.modelParams")}</summary>
        <div className="llm-fields"><LlmModelFields model={suggested} protocol={draft.protocol}
          onPatch={patch => update(replaceModel(draft, index, { ...model, ...patch }))} /></div>
      </details>
      <label className="llm-check"><input type="checkbox" disabled={first} checked={activate}
        onChange={e => { setDirty(true); setActivate(e.target.checked); }} />{t("settings.connections.setGlobal")}</label>
    </>}
    {result && <small role="status">{result}</small>}
  </LlmDialog>;
}
