import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";

export interface ModelIdComboboxProps {
  readonly label: string;
  readonly value: string;
  readonly options: readonly string[];
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly disabled?: boolean;
}

/**
 * Light-themed editable combobox for model IDs.
 * Replaces native `<datalist>` so Chromium/Electron on dark-themed OS/browsers
 * never pops up a mismatched dark native autofill bubble.
 */
export function ModelIdCombobox({
  label,
  value,
  options,
  onChange,
  placeholder,
  disabled = false,
}: ModelIdComboboxProps) {
  const { t } = useTranslation();
  const inputId = useId();
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const [filterActive, setFilterActive] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [popupStyle, setPopupStyle] = useState<CSSProperties>();

  const uniqueOptions = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of options) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  }, [options]);

  const filtered = useMemo(() => {
    if (!filterActive) return uniqueOptions;
    const q = value.trim().toLowerCase();
    if (!q) return uniqueOptions;
    return uniqueOptions.filter((name) => name.toLowerCase().includes(q));
  }, [filterActive, uniqueOptions, value]);

  const isOpen = open && filtered.length > 0 && !disabled;

  const updatePosition = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setPopupStyle(undefined);
      return;
    }
    const gap = 6;
    const margin = 12;
    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const placeAbove = spaceBelow < 180 && spaceAbove > spaceBelow;
    if (placeAbove) {
      setPopupStyle({
        position: "fixed",
        left: rect.left,
        width: rect.width,
        bottom: window.innerHeight - rect.top + gap,
        top: "auto",
        maxHeight: Math.min(240, Math.max(100, spaceAbove - gap)),
      });
    } else {
      setPopupStyle({
        position: "fixed",
        left: rect.left,
        width: rect.width,
        top: rect.bottom + gap,
        bottom: "auto",
        maxHeight: Math.min(240, Math.max(100, spaceBelow - gap)),
      });
    }
  }, []);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
    window.addEventListener("resize", updatePosition);
    document.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      document.removeEventListener("scroll", updatePosition, true);
    };
  }, [isOpen, filtered.length, updatePosition]);

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      setActiveIdx(-1);
      return;
    }
    if (activeIdx >= filtered.length) {
      setActiveIdx(filtered.length - 1);
    }
  }, [isOpen, activeIdx, filtered.length]);

  useEffect(() => {
    if (!isOpen || activeIdx < 0) return;
    const active = listRef.current?.querySelector<HTMLElement>(`[data-option-index="${activeIdx}"]`);
    active?.scrollIntoView?.({ block: "nearest" });
  }, [isOpen, activeIdx]);

  const selectOption = (name: string) => {
    onChange(name);
    setOpen(false);
    setFilterActive(false);
    setActiveIdx(-1);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown") {
      if (uniqueOptions.length === 0) return;
      event.preventDefault();
      if (!isOpen) {
        setFilterActive(false);
        setOpen(true);
        const exact = uniqueOptions.indexOf(value.trim());
        setActiveIdx(exact >= 0 ? exact : 0);
      } else {
        setActiveIdx((prev) => (prev + 1) % filtered.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      if (uniqueOptions.length === 0) return;
      event.preventDefault();
      if (!isOpen) {
        setFilterActive(false);
        setOpen(true);
        setActiveIdx(filtered.length - 1);
      } else {
        setActiveIdx((prev) => (prev <= 0 ? filtered.length - 1 : prev - 1));
      }
      return;
    }
    if (event.key === "Enter" && isOpen && activeIdx >= 0) {
      const picked = filtered[activeIdx];
      if (picked !== undefined) {
        event.preventDefault();
        event.stopPropagation();
        selectOption(picked);
      }
      return;
    }
    if (event.key === "Escape" && isOpen) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      return;
    }
    if (event.key === "Tab" && isOpen) {
      setOpen(false);
    }
  };

  const hasOptions = uniqueOptions.length > 0;
  const listLabel = t("settings.connections.modelList", { defaultValue: "模型列表" });

  return (
    <div className="llm-field llm-fill" ref={rootRef}>
      <label htmlFor={inputId}>{label}</label>
      <div className="llm-combobox" ref={anchorRef}>
        <input
          id={inputId}
          ref={inputRef}
          role="combobox"
          className={hasOptions ? "has-toggle" : undefined}
          spellCheck={false}
          autoComplete="off"
          disabled={disabled}
          placeholder={placeholder}
          value={value}
          aria-autocomplete="list"
          aria-expanded={isOpen}
          aria-controls={isOpen ? listId : undefined}
          aria-activedescendant={isOpen && activeIdx >= 0 ? `${listId}-opt-${activeIdx}` : undefined}
          onFocus={() => {
            if (hasOptions) {
              setFilterActive(false);
              setOpen(true);
            }
          }}
          onClick={() => {
            if (hasOptions) {
              setFilterActive(false);
              setOpen(true);
            }
          }}
          onChange={(event) => {
            onChange(event.target.value);
            setFilterActive(true);
            setActiveIdx(-1);
            if (hasOptions) setOpen(true);
          }}
          onKeyDown={handleKeyDown}
        />
        {hasOptions && (
          <button
            type="button"
            className="llm-combobox-toggle"
            tabIndex={-1}
            disabled={disabled}
            aria-label={listLabel}
            aria-expanded={isOpen}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              if (isOpen) {
                setOpen(false);
              } else {
                setFilterActive(false);
                setOpen(true);
                inputRef.current?.focus();
              }
            }}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
        )}
        {isOpen && (
          <ul
            ref={listRef}
            id={listId}
            role="listbox"
            aria-label={listLabel}
            className="llm-combobox-list"
            data-testid="llm-model-combobox-list"
            style={popupStyle}
          >
            {filtered.map((name, index) => {
              const selected = name === value.trim();
              const active = index === activeIdx;
              return (
                <li
                  key={name}
                  id={`${listId}-opt-${index}`}
                  role="option"
                  aria-selected={selected}
                  data-option-index={index}
                  data-active={active}
                  className="llm-combobox-option"
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActiveIdx(index)}
                  onClick={() => selectOption(name)}
                >
                  <span className="llm-combobox-option-label">{name}</span>
                  {selected && (
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M5 13l4 4L19 7" />
                    </svg>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
