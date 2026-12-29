import { useState } from "react";
import { useTranslation } from "react-i18next";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import rehypeKatex from "rehype-katex";
import type { AskUserPayload } from "../../services/api/chat.js";

export interface AskUserSubmit {
  selected_options: string[];
  free_text: string;
  skipped?: boolean;
}

interface AskUserCardProps {
  ask: AskUserPayload;
  onSubmit: (payload: AskUserSubmit) => Promise<void>;
  disabled?: boolean;
}

function Md({ text }: { text: string }) {
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath, remarkCjkFriendly]} rehypePlugins={[rehypeKatex]}>
      {text}
    </ReactMarkdown>
  );
}

/** 选项行内渲染：块级 p 在 flex 行内会把文字挤到下一行（radio/文字错位），
 *  故选项只用行内元素承载（KaTeX 行内公式不受影响）。 */
function InlineMd({ text }: { text: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkMath, remarkCjkFriendly]}
      rehypePlugins={[rehypeKatex]}
      components={{ p: ({ children }) => <>{children}</> }}
    >
      {text}
    </ReactMarkdown>
  );
}

export function AskUserCard({ ask, onSubmit, disabled }: AskUserCardProps) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<string[]>([]);
  const [freeText, setFreeText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const busy = disabled === true || submitting;
  const hasOptions = ask.options.length > 0;
  const canSubmit =
    ask.required === false ||
    selected.length > 0 ||
    (ask.allow_free_text && freeText.trim().length > 0);

  function toggleOption(opt: string) {
    if (busy) return;
    setError(null);
    if (ask.option_mode === "multiple") {
      setSelected((prev) => (prev.includes(opt) ? prev.filter((o) => o !== opt) : [...prev, opt]));
    } else {
      setSelected([opt]);
    }
  }

  async function submit(skipped = false) {
    if (busy) return;
    if (!skipped && !canSubmit) {
      setError(t("chat.askUser.requiredHint"));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit(
        skipped
          ? { selected_options: [], free_text: "", skipped: true }
          : { selected_options: selected, free_text: freeText },
      );
    } catch {
      setError(t("chat.askUser.submitFailed"));
      setSubmitting(false);
    }
  }

  return (
    <div
      role="group"
      aria-labelledby={`ask-${ask.ask_id}-q`}
      style={{
        border: "1px solid #d9d9d9",
        borderRadius: 8,
        marginTop: 8,
        marginBottom: 8,
        padding: "10px 12px",
        background: "#fff",
        maxWidth: 480,
        width: "100%",
      }}
    >
      <div id={`ask-${ask.ask_id}-q`} style={{ fontWeight: 600, marginBottom: 8 }}>
        <Md text={ask.question} />
      </div>
      {ask.timeout_mode === "none" && (
        <div style={{ fontSize: 12, color: "#888", marginBottom: 8 }}>{t("chat.askUser.noTimeoutHint")}</div>
      )}
      {hasOptions && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 8 }}>
          {ask.options.map((opt) => {
            const checked = selected.includes(opt);
            return (
              <label
                key={opt}
                style={{
                  display: "flex",
                  // 单选/多选行居中对齐：不依赖 marginTop  magic number，
                  // 任何字号下 radio 与首行文字中心天然对齐（Playwright 实测）。
                  alignItems: "center",
                  gap: 8,
                  cursor: busy ? "default" : "pointer",
                  opacity: busy ? 0.7 : 1,
                }}
              >
                <input
                  type={ask.option_mode === "multiple" ? "checkbox" : "radio"}
                  name={`ask-${ask.ask_id}`}
                  checked={checked}
                  disabled={busy}
                  onChange={() => toggleOption(opt)}
                  style={{ flexShrink: 0, margin: 0 }}
                />
                <span style={{ flex: 1, lineHeight: 1.5 }}>
                  <InlineMd text={opt} />
                </span>
              </label>
            );
          })}
        </div>
      )}
      {ask.allow_free_text && (
        <textarea
          aria-label={t("chat.askUser.freeTextLabel")}
          placeholder={ask.placeholder ?? t("chat.askUser.freeTextPlaceholder")}
          value={freeText}
          disabled={busy}
          onChange={(e) => {
            setFreeText(e.target.value);
            setError(null);
          }}
          rows={2}
          style={{ width: "100%", resize: "vertical", marginBottom: 8 }}
        />
      )}
      {error && <div style={{ color: "#ff4d4f", fontSize: 12, marginBottom: 8 }}>{error}</div>}
      <div style={{ display: "flex", gap: 8 }}>
        <button
          type="button"
          disabled={busy || !canSubmit}
          onClick={() => void submit(false)}
          style={{ flex: 1 }}
        >
          {submitting ? t("chat.askUser.submitting") : t("chat.askUser.submit")}
        </button>
        {ask.required === false && (
          <button type="button" disabled={busy} onClick={() => void submit(true)}>
            {t("chat.askUser.skip")}
          </button>
        )}
      </div>
    </div>
  );
}
