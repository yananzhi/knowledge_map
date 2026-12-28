import manifest from "./page-assets.json" with { type: "json" };

/** Public, immutable library assets; independent of users and map data. */
export const PAGE_ASSET_PREFIX = "/api/page-assets/";
export interface PageAssetLibrary {
  readonly package: string;
  readonly version: string;
  readonly directory: string;
  readonly source: string;
  readonly required: readonly string[];
}
export const PAGE_ASSET_MANIFEST: Readonly<Record<"katex" | "mathjax", PageAssetLibrary>> = manifest;
export const PAGE_KATEX_URL = `${PAGE_ASSET_PREFIX}${manifest.katex.directory}/`;
export const PAGE_MATHJAX_URL = `${PAGE_ASSET_PREFIX}${manifest.mathjax.directory}/`;

/** Adapt stored pages at the rendering boundary, without rewriting user data.
 * assetBase is an HTTP URL for desktop srcDoc or a file URL for background Chromium.
 * Match only the versions we ship; unsupported versions are never downloaded. */
export function localizePageAssetUrls(html: string, assetBase = PAGE_ASSET_PREFIX): string {
  const base = assetBase.endsWith("/") ? assetBase : `${assetBase}/`;
  return html
    .replace(/(?<![\w:/])\/api\/page-assets\//g, () => base)
    .replace(/(?:https?:)?\/\/cdn\.jsdelivr\.net\/npm\/katex@0\.16\.11\/dist\//gi, () => `${base}${manifest.katex.directory}/`)
    .replace(/(?:https?:)?\/\/cdn\.jsdelivr\.net\/npm\/mathjax@3(?:\.2\.2)?\/es5\//gi, () => `${base}${manifest.mathjax.directory}/`);
}
