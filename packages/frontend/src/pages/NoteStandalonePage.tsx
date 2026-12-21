import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import type { PluggableList } from "unified";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import "katex/dist/katex.min.css";
import { useTranslation } from "react-i18next";
import type { NoteSnapshot } from "@knowledge-world/shared";
import { apiReadNote, apiReadNoteAsset } from "../services/api/index.js";
import {
  parseNoteStandaloneParams,
  type NoteStandaloneLocation,
} from "../utils/note-standalone-url.js";
import "./NoteStandalonePage.css";

const NOTE_ASSET_URL_RE = /^\.\/assets\/([^/?#]+)$/;
const REMARK_PLUGINS: PluggableList = [remarkGfm, remarkMath];
const REHYPE_PLUGINS: PluggableList = [rehypeKatex];

interface StandaloneNoteImageProps {
  readonly src?: string;
  readonly alt?: string;
  readonly title?: string;
  readonly resolveImageUrl: (url: string) => Promise<string | null>;
}

function StandaloneNoteImage({ src, alt, title, resolveImageUrl }: StandaloneNoteImageProps) {
  const [resolved, setResolved] = useState<{ src: string; ok: boolean } | null>(null);

  useEffect(() => {
    if (!src) return;
    let cancelled = false;
    void resolveImageUrl(src)
      .then((url) => {
        if (cancelled) return;
        if (url) setResolved({ src: url, ok: true });
        else setResolved({ src, ok: false });
      })
      .catch(() => {
        if (!cancelled) setResolved({ src, ok: false });
      });
    return () => {
      cancelled = true;
    };
  }, [resolveImageUrl, src]);

  if (!src) return null;
  if (resolved && !resolved.ok) {
    return <span className="note-standalone-image-fallback">{alt ?? src}</span>;
  }
  return <img src={resolved?.ok ? resolved.src : src} alt={alt ?? ""} title={title} />;
}

function NoteStandaloneInvalid() {
  const { t } = useTranslation();
  useEffect(() => {
    document.title = t("note.badge");
  }, [t]);
  return (
    <div className="note-standalone" data-testid="note-standalone">
      <div
        className="note-standalone-state note-standalone-state-error"
        role="alert"
        data-testid="note-standalone-invalid"
      >
        {t("note.standaloneInvalidLink")}
      </div>
    </div>
  );
}

function NoteStandaloneContent({ location }: { readonly location: NoteStandaloneLocation }) {
  const { t } = useTranslation();
  const { scope, nodeId, noteUid } = location;
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [snapshot, setSnapshot] = useState<NoteSnapshot | null>(null);
  const [error, setError] = useState("");
  const imageUrlCacheRef = useRef(new Map<string, Promise<string | null>>());

  const load = useCallback(async () => {
    setPhase("loading");
    setError("");
    try {
      const next = await apiReadNote(scope, nodeId, noteUid);
      setSnapshot(next);
      setPhase("ready");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase("error");
    }
  }, [scope, nodeId, noteUid]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    document.title = snapshot?.label ?? t("note.badge");
  }, [snapshot?.label, t]);

  const resolveImageUrl = useCallback(async (url: string): Promise<string | null> => {
    const match = NOTE_ASSET_URL_RE.exec(url);
    if (!match) return url;
    const fileName = match[1]!;
    const cache = imageUrlCacheRef.current;
    const cached = cache.get(fileName);
    if (cached) return cached;
    const pending = apiReadNoteAsset(scope, nodeId, noteUid, fileName)
      .then((blob) => {
        if (typeof URL.createObjectURL !== "function") return null;
        return URL.createObjectURL(blob);
      })
      .catch(() => null);
    cache.set(fileName, pending);
    return pending;
  }, [scope, nodeId, noteUid]);

  const components = useMemo<Components>(() => ({
    img: ({ src, alt, title }) => (
      <StandaloneNoteImage
        src={typeof src === "string" ? src : undefined}
        alt={alt}
        title={title}
        resolveImageUrl={resolveImageUrl}
      />
    ),
    a: ({ href, children }) => {
      const external = typeof href === "string" && /^https?:\/\//i.test(href);
      return (
        <a
          href={href}
          {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
        >
          {children}
        </a>
      );
    },
  }), [resolveImageUrl]);

  if (phase === "loading") {
    return (
      <div className="note-standalone" data-testid="note-standalone">
        <div className="note-standalone-state" role="status">{t("note.loading")}</div>
      </div>
    );
  }

  if (phase === "error" || !snapshot) {
    return (
      <div className="note-standalone" data-testid="note-standalone">
        <div className="note-standalone-state note-standalone-state-error" role="alert">
          <p>{t("note.loadFailed", { error })}</p>
          <button type="button" className="note-standalone-button" onClick={() => void load()}>
            {t("note.retry")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="note-standalone" data-testid="note-standalone">
      <header className="note-standalone-header">
        <h1 className="note-standalone-title" data-testid="note-standalone-title">{snapshot.label}</h1>
        <span className="note-standalone-readonly" data-testid="note-standalone-readonly">
          {snapshot.linkSourceId ? t("note.readOnlyReference") : t("note.readOnly")}
        </span>
      </header>
      <article className="note-standalone-body" data-testid="note-standalone-body">
        <ReactMarkdown
          remarkPlugins={REMARK_PLUGINS}
          rehypePlugins={REHYPE_PLUGINS}
          components={components}
        >
          {snapshot.markdown}
        </ReactMarkdown>
      </article>
    </div>
  );
}

/**
 * Standalone read-only note page (`/note?...`).
 *
 * Opened by TabBar's "open in browser" menu item via `window.open` (Electron
 * forwards http(s) URLs to the system browser). Shares the JSON note API with
 * NoteViewer but deliberately skips the editor, drafts, heartbeats and chat
 * context: it is a read-only snapshot for projecting, printing or viewing a
 * note in its own browser tab.
 */
export function NoteStandalonePage() {
  const location = useMemo(
    () => parseNoteStandaloneParams(window.location.search),
    [],
  );
  if (!location) return <NoteStandaloneInvalid />;
  return <NoteStandaloneContent location={location} />;
}
