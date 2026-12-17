# Plan: Stop Auto-Refreshing Quiz Page + Add Manual Refresh Button

## Context

When user clicks "评估答案" (evaluate answers), the quiz page auto-refreshes, destroying all in-iframe state (answers, scroll position, correct/wrong markings from `checkAnswers()`). Root cause: `evaluate_quiz_answers` tool returns `updated_nodes`, SSE "done" event carries them, `handleMapUpdate` increments `pageRefreshKey`, React key changes → iframe unmounts+remounts.

Critically, quiz evaluation does NOT modify the HTML file itself — only `quiz-evaluation.json` and mastery/wrongbook data change. So refreshing the page viewer is unnecessary.

User request: "评估的时候，不要让考试页面刷新了，单单在页面加一个刷新按钮，用户刷新再刷新"

## Approach: Replace auto pageRefreshKey with "needs refresh" indicator + manual refresh

### Data flow after change:
```
evaluate_quiz_answers → updated_nodes
  → SSE "done" → onMapUpdate(updated_nodes)
  → handleMapUpdate:
      - STILL increments mapRefreshKey (map must update)
      - STILL sets highlightNodeIds
      - INSTEAD of setPageRefreshKey(+1): marks matching tabs needsRefresh: true
  → PageViewer stays alive, quiz state preserved ✅
  → User sees "刷新页面" button overlay → clicks → handleRefreshPage → pageRefreshKey increments → iframe remounts
```

## File Changes

### 1. TabBar.tsx — Add `needsRefresh` to Tab interface + orange dot indicator

- Add `needsRefresh?: boolean` to `Tab` interface (line ~8)
- In tab rendering (line ~155), add orange dot after title when `needsRefresh: true`

### 2. Layout.tsx — Core state management changes

**a) Modify `handleMapUpdate` (lines 244-257)**:
- Remove `setPageRefreshKey(+1)` — the key change
- Replace `anyMatch` check with `setTabs()` that marks matching tabs as `needsRefresh: true`

**b) Add `handleRefreshPage(tabId)` callback** (after handleMapUpdate):
```ts
const handleRefreshPage = useCallback((tabId: string) => {
  setTabs((prev) => prev.map((t) =>
    t.id === tabId ? { ...t, needsRefresh: false } : t
  ));
  setPageRefreshKey((k) => k + 1);
}, []);
```

**c) Clean up stale `needsRefresh` on mount** (lines 153-162 cleanup effect):
- Strip `needsRefresh` from all tabs when cleaning up preview tabs (defensive, prevents stale indicators from localStorage)

**d) Pass new props to PageViewer in both layouts**:
- Desktop (line ~555): add `needsRefresh={activeTab.needsRefresh}` and `onRefresh={() => handleRefreshPage(activeTabId)}`
- Mobile (line ~752): add `needsRefresh={mobileActivePage.needsRefresh}` and `onRefresh={() => handleRefreshPage(mobileActivePage!.id)}`

### 3. PageViewer.tsx — Add refresh button overlay

- Add `needsRefresh?: boolean` and `onRefresh?: () => void` to props interface
- Wrap return in `<>` fragment containing iframe + optional overlay
- When `needsRefresh` is true, render floating "刷新页面" button (orange pill, top-right, SVG refresh icon + text)

## No Backend Changes Required

The SSE protocol, agent-flow, and tools remain unchanged. The `updated_nodes` field is still used for map highlighting and tab marking.

## Verification

1. `npm run build` from project root — full compilation
2. `cd packages/backend && npm test` — backend mock tests pass
3. Manual test: open quiz page → fill answers → click "提交答案" → click "评估答案" → verify page does NOT refresh and "刷新页面" button appears
4. Click "刷新页面" → verify page reloads
