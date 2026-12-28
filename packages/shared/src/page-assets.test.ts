import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { localizePageAssetUrls, PAGE_KATEX_URL, PAGE_MATHJAX_URL } from "./page-assets.js";

describe("local page asset URLs", () => {
  it("converts legacy KaTeX and floating MathJax 3 URLs to pinned local files", () => {
    const html = '<link href="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css"><script src="https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js"></script>';
    const result = localizePageAssetUrls(html);
    assert.ok(result.includes(`${PAGE_KATEX_URL}katex.min.css`));
    assert.ok(result.includes(`${PAGE_MATHJAX_URL}tex-mml-chtml.js`));
    assert.ok(!result.includes("cdn.jsdelivr.net"));
  });

  it("resolves both new and legacy URLs for opaque desktop srcDoc without doubling origins", () => {
    const base = "http://127.0.0.1:4321/api/page-assets/";
    const once = localizePageAssetUrls(`<script src="${PAGE_KATEX_URL}katex.min.js"></script>`, base);
    assert.equal(once, `<script src="${base}katex/0.16.11/katex.min.js"></script>`);
    assert.equal(localizePageAssetUrls(once, base), once);
    assert.equal(localizePageAssetUrls('<script src="//cdn.jsdelivr.net/npm/mathjax@3.2.2/es5/tex-mml-chtml.js"></script>', base), `<script src="${base}mathjax/3.2.2/tex-mml-chtml.js"></script>`);
  });

  it("preserves document structure and script loading order when adapting file URLs", () => {
    const html = `<script defer src="${PAGE_KATEX_URL}contrib/auto-render.min.js" onload="ready()"></script><iframe src="viz.html"></iframe>`;
    const result = localizePageAssetUrls(html, "file:///C:/Program%20Files/KnowledgeWorld/page-assets/");
    assert.ok(result.includes('src="file:///C:/Program%20Files/KnowledgeWorld/page-assets/katex/0.16.11/contrib/auto-render.min.js"'));
    assert.ok(result.includes('defer'));
    assert.ok(result.includes('onload="ready()"'));
    assert.ok(result.endsWith('<iframe src="viz.html"></iframe>'));
  });

  it("does not turn unknown versions, foreign hosts or user content into asset paths", () => {
    const html = '<script src="https://cdn.jsdelivr.net.evil.invalid/npm/katex@0.16.11/dist/katex.min.js"></script><script src="https://cdn.jsdelivr.net/npm/katex@0.15.0/dist/katex.min.js"></script><img src="photo.png"><code>$raw$</code>';
    assert.equal(localizePageAssetUrls(html), html);
  });
});
