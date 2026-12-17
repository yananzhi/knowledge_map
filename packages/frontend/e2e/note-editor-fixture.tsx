import { lazy, Suspense, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { NoteEditorAdapter, NoteMarkdownReadResult } from "../src/components/NoteViewer/editor/note-editor-adapter.js";
import "./note-editor-fixture.css";
import "../src/i18n/index.js";

const LazyNoteEditor = lazy(() => import("../src/components/NoteViewer/editor/NoteEditorView.js").then(({ NoteEditorView }) => ({ default: NoteEditorView })));

function NoteEditorFixture() {
  const [source, setSource] = useState<string | null>(null);
  const [savedMarkdown, setSavedMarkdown] = useState<string | null>(null);
  const [markdownForOpen, setMarkdownForOpen] = useState("");
  const [adapter, setAdapter] = useState<NoteEditorAdapter | null>(null);
  const [readResult, setReadResult] = useState<NoteMarkdownReadResult | null>(null);
  const [readOnly, setReadOnly] = useState(false);
  const [editorVisible, setEditorVisible] = useState(false);
  const [editorInstance, setEditorInstance] = useState(0);
  const [reopenPending, setReopenPending] = useState(false);
  const [selectionResult, setSelectionResult] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void fetch("./note-roundtrip.md")
      .then((response) => {
        if (!response.ok) {
          throw new Error(`Fixture request failed: ${response.status}`);
        }
        return response.text();
      })
      .then((markdown) => {
        if (active) setSource(markdown);
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "Unable to load fixture Markdown";
        if (active) setReadResult({ status: "blocked", sourceMarkdown: "", reason: message });
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!reopenPending) return;
    const timeoutId = window.setTimeout(() => {
      setEditorInstance((instance) => instance + 1);
      setEditorVisible(true);
      setReopenPending(false);
    }, 0);
    return () => window.clearTimeout(timeoutId);
  }, [reopenPending]);

  const openNote = () => {
    if (!source) return;
    setMarkdownForOpen(savedMarkdown ?? source);
    setReadOnly(false);
    setEditorInstance((instance) => instance + 1);
    setEditorVisible(true);
  };

  const saveAndReopen = (currentAdapter: NoteEditorAdapter) => {
    const result = currentAdapter.readMarkdown();
    setReadResult(result);
    if (result.status !== "ready") return;
    setSavedMarkdown(result.markdown);
    setMarkdownForOpen(result.markdown);
    setAdapter(null);
    setEditorVisible(false);
    setReopenPending(true);
  };

  return (
    <main className="note-fixture-page">
      <h1>F1 Markdown fixture</h1>
      <p data-testid="fixture-state">{source === null ? "Loading Markdown" : "Markdown loaded"}</p>
      {!editorVisible && <button type="button" onClick={openNote} disabled={source === null}>Open note</button>}
      {editorVisible && (
        <Suspense fallback={<p role="status">Loading note editor</p>}>
          <LazyNoteEditor
            key={editorInstance}
            markdown={markdownForOpen}
            readOnly={readOnly}
            onAdapterReady={setAdapter}
            onMarkdownChange={setReadResult}
            onPasteImages={async (files) => files.map((file) => ({
              path: "./assets/triangle.png",
              name: file.name,
            }))}
            renderToolbar={(currentAdapter) => (
              <>
                <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => currentAdapter.toggleBold()} disabled={readOnly}>Bold selection</button>
                <button
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => currentAdapter.applyTextChanges([{ findText: "原文甲：底乘高", replaceText: "原文甲：底 × 高 ÷ 2" }])}
                  disabled={readOnly}
                >Apply fixed AI change</button>
                <button type="button" onClick={() => currentAdapter.undo()} disabled={readOnly}>Undo</button>
                <button type="button" onClick={() => setReadOnly((value) => !value)}>{readOnly ? "Start editing" : "Read only"}</button>
                <button type="button" onClick={() => saveAndReopen(currentAdapter)} disabled={readOnly}>Save and reopen</button>
                <button
                  type="button"
                  data-testid="read-selection"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => setSelectionResult(JSON.stringify(currentAdapter.readMarkdownSelection()))}
                >
                  Read selection
                </button>
              </>
            )}
          />
        </Suspense>
      )}
      {readResult && (
        <>
          <p data-testid="markdown-status" role="status">
            {readResult.status === "ready" ? `Markdown ready · ${readResult.changedSliceIds.length} changed blocks` : `Markdown blocked · ${readResult.reason}`}
          </p>
          <pre data-testid="markdown-export">{readResult.status === "ready" ? readResult.markdown : readResult.sourceMarkdown}</pre>
        </>
      )}
      {savedMarkdown !== null && <p data-testid="reopen-source">Reopened from Markdown only</p>}
      {selectionResult !== null && <pre data-testid="selection-output">{selectionResult}</pre>}
      {adapter === null && editorVisible && <span data-testid="adapter-loading">Preparing editor</span>}
    </main>
  );
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("Fixture root element is missing");
createRoot(rootElement).render(<NoteEditorFixture />);
