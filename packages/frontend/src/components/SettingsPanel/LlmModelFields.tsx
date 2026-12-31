import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getThinkingLevels, ThinkingEffortLevelSchema, type LlmConnection, type LlmModel } from "@knowledge-world/shared";
import { formatTokenCount, isTokenCountDraft, parseTokenCount } from "../../utils/token-count.js";

function TokenNumberField({ label, placeholder, value, onChange }: {
  label: string; placeholder: string; value: number | undefined; onChange: (value: number | undefined) => void;
}) {
  const [draft, setDraft] = useState(() => formatTokenCount(value));
  const lastValue = useRef(value);
  useEffect(() => {
    if (value === lastValue.current) return;
    lastValue.current = value;
    setDraft(formatTokenCount(value));
  }, [value]);
  return <label>{label}
    <input type="text" spellCheck={false} autoComplete="off" placeholder={placeholder}
      value={draft}
      onChange={event => {
        const text = event.target.value;
        if (!isTokenCountDraft(text)) return;
        setDraft(text);
        const parsed = parseTokenCount(text);
        if (parsed === null) return;
        lastValue.current = parsed;
        onChange(parsed);
      }}
      onBlur={() => {
        const parsed = parseTokenCount(draft);
        if (parsed === null) setDraft(formatTokenCount(value));
        else setDraft(formatTokenCount(parsed));
      }} />
  </label>;
}

export function LlmModelFields({ model, protocol, onPatch }: {
  model: LlmModel;
  protocol: LlmConnection["protocol"];
  // Displayed values may include suggestions specific to the current ID.
  onPatch: (fields: Omit<LlmModel, "model">) => void;
}) {
  const { t } = useTranslation();
  const label = (key: string, fallback: string) => t(`settings.connections.${key}`, { defaultValue: fallback });
  const levels = protocol === "openai" || protocol === "openai-responses" ? getThinkingLevels(model.model, protocol) : [];
  const effort = model.thinking_effort;
  const numberField = (key: "context_window_tokens" | "max_tokens" | "thinking_budget", text: string) => (
    <TokenNumberField label={text} placeholder={label("tokenPlaceholder", "e.g. 128K / 1M")}
      value={model[key]} onChange={value => onPatch({ [key]: value })} />
  );
  return <>
    {numberField("context_window_tokens", label("context", "Context window (tokens)"))}
    {numberField("max_tokens", label("output", "Maximum output (tokens)"))}
    {(levels.length > 0 || effort) && <label>{label("effort", "Thinking effort")}
      <select value={effort ?? ""} onChange={event => {
        const parsed = ThinkingEffortLevelSchema.safeParse(event.target.value);
        onPatch({ thinking_effort: parsed.success ? parsed.data : undefined });
      }}>
        <option value="">{label("modelDefault", "Use model default")}</option>
        {effort && !levels.includes(effort) && <option value={effort} disabled>{effort} ({label("unsupported", "unsupported")})</option>}
        {levels.map(level => <option key={level}>{level}</option>)}
      </select>
    </label>}
    {(protocol === "anthropic" || protocol === "google") && <>
      <label>{label("thinkingMode", "Thinking mode")}
        <select value={model.thinking_mode ?? "auto"} onChange={event => {
          const value = event.target.value;
          if (value === "auto" || value === "enabled" || value === "disabled") onPatch({ thinking_mode: value });
        }}>
          <option value="auto">{label("auto", "Automatic")}</option>
          <option value="enabled">{label("on", "Enabled")}</option>
          <option value="disabled">{label("off", "Disabled")}</option>
        </select>
      </label>
      {model.thinking_mode === "enabled" && numberField("thinking_budget", label("thinkingBudget", "Thinking budget (tokens)"))}
    </>}
    <label>{label("vision", "Image input")}
      <select value={model.vision === undefined ? "" : String(model.vision)} onChange={event => onPatch({ vision: event.target.value === "" ? undefined : event.target.value === "true" })}>
        <option value="">{label("unknown", "Unknown")}</option>
        <option value="true">{label("supportsImages", "Supports images")}</option>
        <option value="false">{label("noImages", "Text only")}</option>
      </select>
    </label>
    <label>{label("proxy", "Proxy URL")}
      <input type="text" spellCheck={false} autoComplete="off" placeholder="http://127.0.0.1:7890"
        value={model.proxy_url ?? ""}
        onChange={event => onPatch({ proxy_url: event.target.value || undefined })} />
    </label>
  </>;
}
