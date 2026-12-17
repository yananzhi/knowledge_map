import type { Middleware, Placement } from "@floating-ui/react";

const MENU_GAP = 10;
const VIEWPORT_PADDING = 10;
const MIN_HEIGHT = 300;

/**
 * Mirrors BlockNote's own suggestion-menu placement, but lets the menu use the
 * full available viewport height instead of its fixed 600px cap. The menu only
 * scrolls when the command list truly cannot fit on screen.
 */
const placeBelowUnlessCramped: Middleware = {
  name: "noteSuggestionPlace",
  async fn(state) {
    const { rects, placement, platform } = state;
    const floating = { ...rects.floating, height: MIN_HEIGHT };
    const below = await platform.detectOverflow(
      {
        ...state,
        rects: { ...rects, floating },
        y: rects.reference.y + rects.reference.height + MENU_GAP,
      },
      { padding: VIEWPORT_PADDING },
    );
    let wanted: Placement = "bottom-start";
    if (below.bottom > 0) {
      const above = await platform.detectOverflow(
        {
          ...state,
          rects: { ...rects, floating },
          y: rects.reference.y - MENU_GAP - MIN_HEIGHT,
        },
        { padding: VIEWPORT_PADDING },
      );
      if (above.top < below.bottom) wanted = "top-start";
    }
    if (wanted === placement) return {};
    return { reset: { placement: wanted } };
  },
};

const offsetMenu: Middleware = {
  name: "noteSuggestionOffset",
  fn(state) {
    return { y: state.placement.startsWith("top") ? -MENU_GAP : MENU_GAP };
  },
};

const keepInViewport: Middleware = {
  name: "noteSuggestionShift",
  fn(state) {
    const maxWidth = Math.max(0, window.innerWidth - VIEWPORT_PADDING * 2);
    state.elements.floating.style.maxWidth = `${maxWidth}px`;
    const width = Math.min(state.rects.floating.width, maxWidth);
    const right = state.x + width;
    let delta = 0;
    if (state.x < VIEWPORT_PADDING) delta = VIEWPORT_PADDING - state.x;
    else if (right > window.innerWidth - VIEWPORT_PADDING) {
      delta = window.innerWidth - VIEWPORT_PADDING - right;
    }
    return delta === 0 ? {} : { x: delta };
  },
};

const fitToViewportHeight: Middleware = {
  name: "noteSuggestionFit",
  fn(state) {
    const { rects, placement } = state;
    const available = placement.startsWith("top")
      ? rects.reference.y - VIEWPORT_PADDING - MENU_GAP
      : window.innerHeight - (rects.reference.y + rects.reference.height) - VIEWPORT_PADDING - MENU_GAP;
    const maxHeight = Math.max(0, Math.floor(Math.min(
      available,
      window.innerHeight - VIEWPORT_PADDING * 2,
    )));
    state.elements.floating.style.maxHeight = `${maxHeight}px`;
    return {};
  },
};

export const noteEditorSuggestionMiddleware: Middleware[] = [
  placeBelowUnlessCramped,
  offsetMenu,
  keepInViewport,
  fitToViewportHeight,
];
