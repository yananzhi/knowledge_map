import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type RefObject,
  type TextareaHTMLAttributes,
  type KeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { MathTemplates } from "./MathTemplates.js";
import {
  applyLatexCommandSuggestion,
  findLatexCommandToken,
  insertLatexTemplate,
  type LatexCommandToken,
  type LatexSuggestionResult,
} from "./latex-autocomplete.js";
import {
  listLatexCommandSuggestions,
  renderLatexCommandPreview,
  type LatexCommandDefinition,
} from "./latex-commands.js";
import {
  readRecentLatexCommands,
  recordLatexCommandUsage,
} from "./latex-recent-commands.js";

type NativeInputProps = Omit<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  "value" | "onChange" | "onKeyDown"
>;

export interface LatexSourceInputProps extends NativeInputProps {
  readonly inputRef?: RefObject<HTMLTextAreaElement | null>;
  readonly onNextSlot?: () => void;
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  /** Fallback key handler; only called when the suggestion popup did not consume the key. */
  readonly onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}

function tokenKey(token: LatexCommandToken): string {
  return `${token.start}:${token.end}:${token.query}`;
}

/**
 * LaTeX source input with command autocomplete: typing `\prefix` lists
 * matching KaTeX commands with rendered previews (recently used commands
 * first). Enter accepts the highlighted candidate, Escape only closes the
 * popup; once the popup is closed the input's normal Enter/Escape handlers
 * (save/cancel) run again.
 */
export function LatexSourceInput({
  inputRef: externalRef,
  onNextSlot,
  value,
  onValueChange,
  onKeyDown,
  onKeyUp,
  onClick,
  onPaste,
  ...rest
}: LatexSourceInputProps) {
  const { t } = useTranslation();
  const localRef = useRef<HTMLTextAreaElement>(null);
  const inputRef = externalRef ?? localRef;
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  const pendingCaret = useRef<number | null>(null);
  const [token, setToken] = useState<LatexCommandToken | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  const suggestions = useMemo(() => {
    if (!token) return [];
    return listLatexCommandSuggestions(token.query, readRecentLatexCommands());
  }, [token]);

  const open = token !== null
    && suggestions.length > 0
    && dismissedKey !== tokenKey(token);
  const selectedIndex = open ? Math.min(activeIndex, suggestions.length - 1) : -1;
  const previews = useMemo(
    () => (open ? suggestions.map((command) => renderLatexCommandPreview(command.sample)) : []),
    [open, suggestions],
  );

  const syncTokenFromCursor = (text: string, cursor: number) => {
    const next = findLatexCommandToken(text, cursor);
    const nextKey = next ? tokenKey(next) : null;
    const currentKey = token ? tokenKey(token) : null;
    if (nextKey === currentKey) return;
    setToken(next);
    setActiveIndex(0);
  };

  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const input = event.currentTarget;
    const nextValue = input.value;
    onValueChange(nextValue);
    setDismissedKey(null);
    syncTokenFromCursor(nextValue, input.selectionStart ?? nextValue.length);
  };

  const insert = (command: LatexCommandDefinition, result: LatexSuggestionResult) => {
    if (command.name.startsWith("\\")) recordLatexCommandUsage(command.name);
    pendingCaret.current = result.cursor;
    onValueChange(result.value);
    setToken(null);
    setActiveIndex(0);
    setDismissedKey(null);
  };

  const accept = (command: LatexCommandDefinition) => {
    if (token) insert(command, applyLatexCommandSuggestion(value, token, command));
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (open) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        setActiveIndex((selectedIndex + 1) % suggestions.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        setActiveIndex((selectedIndex - 1 + suggestions.length) % suggestions.length);
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        event.stopPropagation();
        const command = suggestions[selectedIndex];
        if (command) accept(command);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (token) setDismissedKey(tokenKey(token));
        return;
      }
    }
    if (onNextSlot && event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      setToken(null);
      onNextSlot();
      return;
    }
    onKeyDown?.(event);
  };

  useLayoutEffect(() => {
    const caret = pendingCaret.current;
    if (caret === null) return;
    pendingCaret.current = null;
    const input = inputRef.current;
    if (!input || input.value.length < caret) return;
    input.focus();
    input.setSelectionRange(caret, caret);
  });

  useEffect(() => {
    if (!open || selectedIndex < 0) return;
    const active = listRef.current?.querySelector<HTMLElement>(
      `[data-latex-suggestion-index="${selectedIndex}"]`,
    );
    active?.scrollIntoView?.({ block: "nearest" });
  }, [open, selectedIndex]);

  return (
    <div className="note-latex-input">
      <textarea
        {...rest}
        ref={inputRef}
        rows={3}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        value={value}
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-option-${selectedIndex}` : undefined}
        onChange={handleChange}
        onPaste={(event) => {
          setToken(null);
          onPaste?.(event);
        }}
        onBlur={() => setToken(null)}
        onKeyDown={handleKeyDown}
        onKeyUp={(event) => {
          if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
            syncTokenFromCursor(event.currentTarget.value, event.currentTarget.selectionStart ?? event.currentTarget.value.length);
          }
          onKeyUp?.(event);
        }}
        onClick={(event) => {
          syncTokenFromCursor(event.currentTarget.value, event.currentTarget.selectionStart ?? event.currentTarget.value.length);
          onClick?.(event);
        }}
      />
      {open ? (
        <ul
          ref={listRef}
          id={listId}
          className="note-latex-suggestions"
          role="listbox"
          aria-label={t("noteEditor.mathCommands")}
        >
          {suggestions.map((command, index) => {
            const preview = previews[index] ?? null;
            const selected = index === selectedIndex;
            return (
              <li
                key={command.name}
                id={`${listId}-option-${index}`}
                data-latex-suggestion-index={index}
                role="option"
                aria-selected={selected}
                className={selected
                  ? "note-latex-suggestion note-latex-suggestion-selected"
                  : "note-latex-suggestion"}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => accept(command)}
              >
                <code className="note-latex-suggestion-name">{command.name}</code>
                {preview === null ? (
                  <span className="note-latex-suggestion-preview note-latex-suggestion-preview-empty">—</span>
                ) : (
                  <span
                    className="note-latex-suggestion-preview"
                    aria-hidden="true"
                    dangerouslySetInnerHTML={{ __html: preview }}
                  />
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      <MathTemplates onPick={(command) => {
        const input = inputRef.current;
        if (!input) return;
        insert(command, insertLatexTemplate(value, input.selectionStart, input.selectionEnd, command));
      }} />
    </div>
  );
}
