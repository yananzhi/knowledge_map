/**
 * ColorSchemeContext — manages knowledge map full color scheme.
 *
 * Three preset schemes, each defining node fills, font color, background,
 * borders, links, legend text, and button colors:
 *
 * - "default":       Blue/green/orange nodes, dark text, white background
 * - "soft":          Muted sage/amber nodes, warm brown text, ivory background (eye-care)
 * - "high-contrast": Saturated nodes, white text, dark navy background
 *
 * Persisted to localStorage under key "knowledge-world:color-scheme".
 */

import React, { useState, useEffect, useContext, useCallback } from "react";

export type ColorSchemeName = "default" | "soft" | "high-contrast";

/** Node status fill colors only — used by NodeSearch and other lightweight consumers */
export interface StatusColors {
  unvisited: string;
  mastered: string;
  need_review: string;
}

/** Full map color scheme — used by KnowledgeMap for all visual elements */
export interface MapColorScheme extends StatusColors {
  font: string;            // Node label text color
  background: string;      // Map SVG background color
  border: string;          // Node rect stroke color
  link: string;            // Link/line stroke color
  legendText: string;      // Legend text color
  expandBtnBg: string;     // Expand button circle fill
  expandBtnBorder: string; // Expand button circle stroke
  expandBtnText: string;   // Expand button "+" text fill
  navBtnBg: string;        // Navigate-up button circle fill
  navBtnBorder: string;    // Navigate-up button circle stroke
  navBtnText: string;      // Navigate-up button "+" text fill
}

const STORAGE_KEY = "knowledge-world:color-scheme";

export const COLOR_SCHEMES: Record<ColorSchemeName, MapColorScheme> = {
  default: {
    unvisited: "#1E88E5",
    mastered: "#4CAF50",
    need_review: "#FF9800",
    font: "#333333",
    background: "#FFFFFF",
    border: "#FFFFFF",
    link: "#CCCCCC",
    legendText: "#666666",
    expandBtnBg: "#FFFFFF",
    expandBtnBorder: "#BBBBBB",
    expandBtnText: "#666666",
    navBtnBg: "#EEEEEE",
    navBtnBorder: "#DDDDDD",
    navBtnText: "#CCCCCC",
  },
  soft: {
    unvisited: "#6B9DBF",
    mastered: "#7BAF7B",
    need_review: "#C49A5C",
    font: "#3D3228",
    background: "#F5F0E8",
    border: "#F5F0E8",
    link: "#C8BFB3",
    legendText: "#7A7062",
    expandBtnBg: "#F5F0E8",
    expandBtnBorder: "#C8BFB3",
    expandBtnText: "#7A7062",
    navBtnBg: "#E8E0D4",
    navBtnBorder: "#C8BFB3",
    navBtnText: "#A09888",
  },
  "high-contrast": {
    unvisited: "#2196F3",
    mastered: "#4CAF50",
    need_review: "#FF9800",
    font: "#FFFFFF",
    background: "#1A1A2E",
    border: "#2A2A4A",
    link: "#4A4A6A",
    legendText: "#B0B0C8",
    expandBtnBg: "#2A2A4A",
    expandBtnBorder: "#4A4A6A",
    expandBtnText: "#B0B0C8",
    navBtnBg: "#2A2A4A",
    navBtnBorder: "#3A3A5A",
    navBtnText: "#6A6A8A",
  },
};

export const COLOR_SCHEME_LABEL_KEYS: Record<ColorSchemeName, string> = {
  default: "colorScheme.default",
  soft: "colorScheme.soft",
  "high-contrast": "colorScheme.highContrast",
};

export const COLOR_SCHEME_ORDER: ColorSchemeName[] = ["default", "soft", "high-contrast"];

interface ColorSchemeContextValue {
  scheme: ColorSchemeName;
  colors: MapColorScheme;
  setScheme: (scheme: ColorSchemeName) => void;
  cycleScheme: () => void;
}

export const ColorSchemeContext = React.createContext<ColorSchemeContextValue>({
  scheme: "default",
  colors: COLOR_SCHEMES.default,
  setScheme: () => {},
  cycleScheme: () => {},
});

/** Hook — returns the full context value (scheme name + colors + setters) */
export function useColorScheme(): ColorSchemeContextValue {
  return useContext(ColorSchemeContext);
}

/** Hook — convenience: returns just the status colors record (for NodeSearch etc.) */
export function useStatusColors(): StatusColors {
  return useContext(ColorSchemeContext).colors;
}

function readStoredScheme(): ColorSchemeName {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored && stored in COLOR_SCHEMES) {
      return stored as ColorSchemeName;
    }
  } catch {
    // localStorage unavailable (e.g. SSR) — fall through to default
  }
  return "default";
}

/** Provider component — wraps the app, persists scheme to localStorage */
export function ColorSchemeProvider({ children }: { children: React.ReactNode }) {
  const [scheme, setSchemeState] = useState<ColorSchemeName>(readStoredScheme);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, scheme);
    } catch {
      // ignore storage errors
    }
  }, [scheme]);

  const setScheme = useCallback((s: ColorSchemeName) => {
    setSchemeState(s);
  }, []);

  const cycleScheme = useCallback(() => {
    setSchemeState((prev: ColorSchemeName) => {
      const idx = COLOR_SCHEME_ORDER.indexOf(prev);
      const nextIdx = (idx + 1) % COLOR_SCHEME_ORDER.length;
      return COLOR_SCHEME_ORDER[nextIdx];
    });
  }, []);

  const value: ColorSchemeContextValue = {
    scheme,
    colors: COLOR_SCHEMES[scheme],
    setScheme,
    cycleScheme,
  };

  return (
    <ColorSchemeContext.Provider value={value}>
      {children}
    </ColorSchemeContext.Provider>
  );
}
