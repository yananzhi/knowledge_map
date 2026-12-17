import { useTranslation } from "react-i18next";
import { getThinkingLevels, ThinkingEffortLevelSchema, type LlmConnection, type LlmModel } from "@knowledge-world/shared";

export function LlmModelFields({ model, protocol, onChange }: {
  model: LlmModel;
  protocol: LlmConnection["protocol"];
  onChange: (model: LlmModel) => void;
}) {
  const { t } = useTranslation();
  const label = (key: string, fallback: string) => t(`settings.connections.${key}`, { defaultValue: fallback });
  const levels = protocol === "openai" || protocol === "openai-responses" ? getThinkingLevels(model.model, protocol) : [];
  const effort = model.thinking_effort;
  const numberField = (key: "context_window_tokens" | "max_tokens" | "thinking_budget", text: string) => (
    <label>{text}
      <input type="number" min={1} value={model[key] ?? ""} onChange={event => onChange({ ...model, [key]: event.target.value === "" ? undefined : Number(event.target.value) })} />
    </label>
  );
  return <>
    {numberField("context_window_tokens", label("context", "Context window (tokens)"))}
    {numberField("max_tokens", label("output", "Maximum output (tokens)"))}
    {(levels.length > 0 || effort) && <label>{label("effort", "Thinking effort")}
      <select value={effort ?? ""} onChange={event => {
        const parsed = ThinkingEffortLevelSchema.safeParse(event.target.value);
        onChange({ ...model, thinking_effort: parsed.success ? parsed.data : undefined });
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
          if (value === "auto" || value === "enabled" || value === "disabled") onChange({ ...model, thinking_mode: value });
        }}>
          <option value="auto">{label("auto", "Automatic")}</option>
          <option value="enabled">{label("on", "Enabled")}</option>
          <option value="disabled">{label("off", "Disabled")}</option>
        </select>
      </label>
      {model.thinking_mode === "enabled" && numberField("thinking_budget", label("thinkingBudget", "Thinking budget (tokens)"))}
    </>}
    <label>{label("vision", "Image input")}
      <select value={model.vision === undefined ? "" : String(model.vision)} onChange={event => onChange({ ...model, vision: event.target.value === "" ? undefined : event.target.value === "true" })}>
        <option value="">{label("unknown", "Unknown")}</option>
        <option value="true">{label("supportsImages", "Supports images")}</option>
        <option value="false">{label("noImages", "Text only")}</option>
      </select>
    </label>
  </>;
}
