export interface KnownDivergence {
  readonly category: string;
  readonly reason: string;
}

const GFM_AUTOLINK_EXTENSION: KnownDivergence = {
  category: "gfm-autolink-extension",
  reason:
    "These core-mode examples expect bare URLs/emails to stay literal; the Note renderer always enables remark-gfm extended autolink literals, so they become links (intended GFM-mode behavior).",
};

const MICROMARK_LIMITATION: KnownDivergence = {
  category: "micromark-limitation",
  reason:
    "remark-gfm uses micromark's extended autolink tokenizer, which has an upstream TODO for cmark-gfm parity (mailto:/xmpp: prefixes and emails after `/`).",
};

const MARKDOWN_IT_TYPOGRAPHER: KnownDivergence = {
  category: "markdown-it-typographer",
  reason: "markdown-it fixture expects typographer replacements (quotes / dashes) that the Note renderer does not enable.",
};

const MARKDOWN_IT_URL_NORMALIZER: KnownDivergence = {
  category: "markdown-it-url-normalizer",
  reason:
    "markdown-it fixture asserts markdown-it's own URL normalization (IDN/punycode decoding, percent-decoding in link text, IPv6 bracket preservation); the Note renderer uses micromark/remark's URL normalization.",
};

const MARKDOWN_IT_STRIKETHROUGH: KnownDivergence = {
  category: "markdown-it-strikethrough-plugin",
  reason:
    "markdown-it's strikethrough plugin accepts single `~` and its own `~~~~` nesting rules; the Note renderer follows GFM strikethrough (`~~` only) and has no typographer.",
};

const MARKDOWN_IT_TABLE_PLUGIN: KnownDivergence = {
  category: "markdown-it-table-plugin",
  reason:
    "markdown-it's table plugin gives different precedence to ATX headings / lists and different escaped-pipe handling than remark-gfm; one case also depends on typographer (`---` -> em dash).",
};

const LEGACY_MARKDOWN_PL: KnownDivergence = {
  category: "legacy-markdown-pl",
  reason:
    "MarkdownTest_1.0 (Markdown.pl) legacy behavior differs from CommonMark/GFM: space-separated reference labels, list binding after hard-wrapped lines, unescaped quotes in titles, and tab-indented code columns.",
};

function entry(reason: KnownDivergence): KnownDivergence {
  return reason;
}

export const KNOWN_DIVERGENCES: Readonly<Record<string, KnownDivergence>> = {
  // Core-mode autolink examples evaluated under an always-on GFM renderer.
  "commonmark/602": entry(GFM_AUTOLINK_EXTENSION),
  "commonmark/606": entry(GFM_AUTOLINK_EXTENSION),
  "commonmark/608": entry(GFM_AUTOLINK_EXTENSION),
  "commonmark/611": entry(GFM_AUTOLINK_EXTENSION),
  "commonmark/612": entry(GFM_AUTOLINK_EXTENSION),
  "gfm/spec#598": entry(GFM_AUTOLINK_EXTENSION),
  "gfm/spec#602": entry(GFM_AUTOLINK_EXTENSION),
  "gfm/spec#604": entry(GFM_AUTOLINK_EXTENSION),
  "gfm/spec#607": entry(GFM_AUTOLINK_EXTENSION),
  "gfm/spec#608": entry(GFM_AUTOLINK_EXTENSION),
  "markdown-it/commonmark/good#602": entry(GFM_AUTOLINK_EXTENSION),
  "markdown-it/commonmark/good#606": entry(GFM_AUTOLINK_EXTENSION),
  "markdown-it/commonmark/good#608": entry(GFM_AUTOLINK_EXTENSION),
  "markdown-it/commonmark/good#611": entry(GFM_AUTOLINK_EXTENSION),
  "markdown-it/commonmark/good#612": entry(GFM_AUTOLINK_EXTENSION),
  "markdown-it/commonmark/spec#602": entry(GFM_AUTOLINK_EXTENSION),
  "markdown-it/commonmark/spec#606": entry(GFM_AUTOLINK_EXTENSION),
  "markdown-it/commonmark/spec#608": entry(GFM_AUTOLINK_EXTENSION),
  "markdown-it/commonmark/spec#611": entry(GFM_AUTOLINK_EXTENSION),
  "markdown-it/commonmark/spec#612": entry(GFM_AUTOLINK_EXTENSION),

  "gfm/extensions#19": entry(MICROMARK_LIMITATION),

  // markdown-it fixture suite: these files exercise markdown-it's own plugins
  // and normalizer rather than the CommonMark/GFM dialect the Note uses.
  "markdown-it/markdown-it/commonmark_extras#7": entry(MARKDOWN_IT_TYPOGRAPHER),
  "markdown-it/markdown-it/commonmark_extras#28": {
    category: "markdown-it-parser-dialect",
    reason: "markdown-it rejects the `([](url (xxx())` link-title form as literal text; remark/CommonMark parses it differently.",
  },
  "markdown-it/markdown-it/commonmark_extras#70": {
    category: "micromark-alt-newline",
    reason: "remark/micromark removes the line break inside an image description; markdown-it keeps it as a newline in alt text.",
  },
  "markdown-it/markdown-it/commonmark_extras#75": {
    category: "micromark-unicode-punctuation",
    reason: "Non-BMP punctuation/symbol Unicode classification in emphasis differs between micromark and markdown-it.",
  },
  "markdown-it/markdown-it/commonmark_extras#94": {
    category: "micromark-reference-label",
    reason: "Nested brackets inside a reference label are parsed differently by micromark and markdown-it.",
  },
  "markdown-it/markdown-it/fatal#3": {
    category: "markdown-it-url-malformed-entity",
    reason: "Malformed UTF-16 surrogate entity in a URL is kept literally by markdown-it; micromark normalizes it to U+FFFD.",
  },
  "markdown-it/markdown-it/normalize#1": entry(MARKDOWN_IT_URL_NORMALIZER),
  "markdown-it/markdown-it/normalize#3": entry(MARKDOWN_IT_URL_NORMALIZER),
  "markdown-it/markdown-it/normalize#4": entry(MARKDOWN_IT_URL_NORMALIZER),
  "markdown-it/markdown-it/normalize#5": entry(MARKDOWN_IT_URL_NORMALIZER),
  "markdown-it/markdown-it/normalize#7": entry(MARKDOWN_IT_URL_NORMALIZER),
  "markdown-it/markdown-it/normalize#9": entry(MARKDOWN_IT_URL_NORMALIZER),
  "markdown-it/markdown-it/normalize#10": entry(MARKDOWN_IT_URL_NORMALIZER),
  "markdown-it/markdown-it/normalize#11": entry(MARKDOWN_IT_URL_NORMALIZER),
  "markdown-it/markdown-it/normalize#13": entry(MARKDOWN_IT_URL_NORMALIZER),
  "markdown-it/markdown-it/normalize#14": entry(MARKDOWN_IT_URL_NORMALIZER),
  "markdown-it/markdown-it/normalize#15": entry(MARKDOWN_IT_URL_NORMALIZER),
  "markdown-it/markdown-it/normalize#16": entry(MARKDOWN_IT_URL_NORMALIZER),
  "markdown-it/markdown-it/strikethrough#2": entry(MARKDOWN_IT_STRIKETHROUGH),
  "markdown-it/markdown-it/strikethrough#3": entry(MARKDOWN_IT_STRIKETHROUGH),
  "markdown-it/markdown-it/strikethrough#4": entry(MARKDOWN_IT_STRIKETHROUGH),
  "markdown-it/markdown-it/strikethrough#5": entry(MARKDOWN_IT_STRIKETHROUGH),
  "markdown-it/markdown-it/strikethrough#13": entry(MARKDOWN_IT_STRIKETHROUGH),
  "markdown-it/markdown-it/strikethrough#14": entry(MARKDOWN_IT_STRIKETHROUGH),
  "markdown-it/markdown-it/strikethrough#15": entry(MARKDOWN_IT_STRIKETHROUGH),
  "markdown-it/markdown-it/tables#6": entry(MARKDOWN_IT_TABLE_PLUGIN),
  "markdown-it/markdown-it/tables#15": entry(MARKDOWN_IT_TABLE_PLUGIN),
  "markdown-it/markdown-it/tables#16": entry(MARKDOWN_IT_TABLE_PLUGIN),
  "markdown-it/markdown-it/tables#27": entry(MARKDOWN_IT_TABLE_PLUGIN),
  "markdown-it/markdown-it/tables#35": entry(MARKDOWN_IT_TABLE_PLUGIN),

  // Original Markdown.pl test suite (legacy dialect).
  "markdown-test-1.0/Amps and angle encoding": entry(LEGACY_MARKDOWN_PL),
  "markdown-test-1.0/Hard-wrapped paragraphs with list-like lines": entry(LEGACY_MARKDOWN_PL),
  "markdown-test-1.0/Links, reference style": entry(LEGACY_MARKDOWN_PL),
  "markdown-test-1.0/Links, shortcut references": entry(LEGACY_MARKDOWN_PL),
  "markdown-test-1.0/Literal quotes in titles": entry(LEGACY_MARKDOWN_PL),
  "markdown-test-1.0/Tabs": entry(LEGACY_MARKDOWN_PL),
};

export function knownDivergenceFor(caseId: string): KnownDivergence | undefined {
  return KNOWN_DIVERGENCES[caseId];
}
