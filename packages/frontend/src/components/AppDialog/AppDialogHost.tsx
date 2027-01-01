import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import {
  getAppDialogSnapshot,
  registerAppDialogHost,
  settleActiveAppDialog,
  subscribeAppDialog,
  type AppDialogRequest,
  type AppDialogTone,
} from "./app-dialog.js";
import "./AppDialog.css";

function DialogGlyph({ kind, tone }: { readonly kind: AppDialogRequest["kind"]; readonly tone: AppDialogTone }) {
  const props = {
    width: 18,
    height: 18,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.9,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  if (tone === "warning" || tone === "danger") {
    return (
      <svg {...props}>
        <path d="M10.3 3.9 2.4 17.5a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
        <path d="M12 9v4" />
        <path d="M12 17h.01" />
      </svg>
    );
  }
  if (kind === "prompt") {
    return (
      <svg {...props}>
        <path d="M12 20h9" />
        <path d="M16.5 3.5a2.1 2.1 0 1 1 3 3L7 19l-4 1 1-4Z" />
      </svg>
    );
  }
  return (
    <svg {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 10v6" />
      <path d="M12 7h.01" />
    </svg>
  );
}

function ActiveAppDialog({ request }: { readonly request: AppDialogRequest }) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const messageId = useId();
  const [inputValue, setInputValue] = useState(
    request.kind === "prompt" ? (request.options.defaultValue ?? "") : "",
  );

  const tone: AppDialogTone = request.kind === "prompt" ? "default" : (request.options.tone ?? "default");
  const title = request.options.title || {
    alert: t("appDialog.noticeTitle", { defaultValue: "提示" }),
    confirm: t("appDialog.confirmTitle", { defaultValue: "请确认" }),
    prompt: t("appDialog.inputTitle", { defaultValue: "请输入" }),
    unsaved: t("appDialog.unsavedTitle", { defaultValue: "未保存的修改" }),
  }[request.kind];
  const confirmLabel =
    request.options.confirmLabel ??
    (request.kind === "alert"
      ? t("appDialog.ok", { defaultValue: "知道了" })
      : request.kind === "unsaved"
        ? t("common.save", { defaultValue: "保存" })
        : t("common.confirm", { defaultValue: "确认" }));
  const cancelLabel =
    request.kind === "alert"
      ? undefined
      : (request.options.cancelLabel ?? t("common.cancel", { defaultValue: "取消" }));

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
      dialog.open = true;
    }

    if (request.kind === "prompt") {
      inputRef.current?.focus({ preventScroll: true });
      inputRef.current?.select();
    } else if (request.kind === "confirm" && tone === "danger") {
      cancelRef.current?.focus({ preventScroll: true });
    } else {
      confirmRef.current?.focus({ preventScroll: true });
    }

    return () => {
      if (typeof dialog.close === "function" && dialog.open) {
        dialog.close();
      } else {
        dialog.removeAttribute("open");
      }
    };
  }, [request.kind, tone]);

  const handleCancel = () => {
    settleActiveAppDialog({ accepted: false });
  };

  const handleConfirm = () => {
    if (request.kind === "prompt") {
      settleActiveAppDialog({ accepted: true, value: inputValue });
    } else {
      settleActiveAppDialog({ accepted: true });
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="kw-app-dialog"
      data-testid="app-dialog"
      data-dialog-kind={request.kind}
      data-tone={tone}
      role={request.kind === "prompt" ? "dialog" : "alertdialog"}
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={messageId}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        handleCancel();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) {
          handleCancel();
        }
      }}
    >
      <form
        className="kw-app-dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          handleConfirm();
        }}
      >
        <header className="kw-app-dialog-header">
          <span className="kw-app-dialog-badge">
            <DialogGlyph kind={request.kind} tone={tone} />
          </span>
          <h2 id={titleId} className="kw-app-dialog-title">
            {title}
          </h2>
          <button
            type="button"
            className="kw-app-dialog-close"
            aria-label={t("common.close", { defaultValue: "关闭" })}
            onClick={handleCancel}
          >
            ×
          </button>
        </header>
        <div className="kw-app-dialog-body">
          <p id={messageId} className="kw-app-dialog-message" data-testid="app-dialog-message">
            {request.options.message}
          </p>
          {request.kind === "prompt" && (
            <input
              ref={inputRef}
              type="text"
              className="kw-app-dialog-input"
              data-testid="app-dialog-input"
              autoComplete="off"
              placeholder={request.options.placeholder}
              value={inputValue}
              onChange={(event) => setInputValue(event.target.value)}
            />
          )}
        </div>
        <footer className="kw-app-dialog-footer">
          {request.kind === "unsaved" && (
            <button
              type="button"
              className="kw-app-dialog-btn"
              data-testid="app-dialog-discard"
              onClick={() => settleActiveAppDialog({ accepted: false, discard: true })}
            >
              {t("appDialog.discard", { defaultValue: "放弃" })}
            </button>
          )}
          {cancelLabel !== undefined && (
            <button
              ref={cancelRef}
              type="button"
              className="kw-app-dialog-btn"
              data-testid="app-dialog-cancel"
              onClick={handleCancel}
            >
              {cancelLabel}
            </button>
          )}
          <button
            ref={confirmRef}
            type="submit"
            className={`kw-app-dialog-btn ${tone === "danger" ? "kw-app-dialog-btn-danger" : "kw-app-dialog-btn-primary"}`}
            data-testid="app-dialog-confirm"
          >
            {confirmLabel}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

export function AppDialogHost() {
  const hostIdRef = useRef<symbol | null>(null);
  if (hostIdRef.current === null) {
    hostIdRef.current = Symbol("AppDialogHost");
  }
  const hostId = hostIdRef.current;

  useLayoutEffect(() => registerAppDialogHost(hostId), [hostId]);

  const { active, primaryHostId } = useSyncExternalStore(
    subscribeAppDialog,
    getAppDialogSnapshot,
    getAppDialogSnapshot,
  );

  if (!active || primaryHostId !== hostId) return null;
  return <ActiveAppDialog key={active.id} request={active} />;
}
