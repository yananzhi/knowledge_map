#!/usr/bin/env node
/**
 * Generates `src/components/NoteViewer/editor/latex-commands.generated.ts`
 * from the bundled KaTeX dist bundle.
 *
 * Why this exists: the LaTeX formula source inputs offer command completion
 * with a rendered preview, and every parameterised KaTeX command needs an
 * insertion template plus a caret offset. Instead of hand-maintaining ~240
 * argument templates, we read KaTeX's own `defineFunction` / `defineSymbol` /
 * `defineMacro` tables once and validate every preview sample with KaTeX
 * itself. Templates are emitted as `{}` placeholders (caret placed inside the
 * first brace pair) unless the command is a context-dependent case below.
 *
 * Usage (from the repository root):
 *   node packages/frontend/scripts/generate-latex-commands.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const katex = require("katex");

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const katexDistPath = path.join(repoRoot, "node_modules/katex/dist/katex.mjs");
const katexPackage = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "node_modules/katex/package.json"), "utf8"),
);
const outputPath = path.resolve(
  here,
  "../src/components/NoteViewer/editor/latex-commands.generated.ts",
);

/** Preview options mirror `MathPreview` in note-editor-schema.tsx. */
const PREVIEW_OPTIONS = {
  throwOnError: true,
  trust: false,
  strict: "ignore",
  maxExpand: 1000,
  maxSize: 20,
};

const code = fs.readFileSync(katexDistPath, "utf8");

function matchBalanced(text, openIndex, openCh, closeCh) {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function evalLiteral(js) {
  return new Function(`return (${js});`)();
}

function parseFunctions() {
  const sizeMatch = /var sizeFuncs = (\[[\s\S]*?\]);/.exec(code);
  const sizeFuncs = sizeMatch ? evalLiteral(sizeMatch[1]) : [];
  const specs = [];
  let idx = 0;
  while ((idx = code.indexOf("defineFunction({", idx)) >= 0) {
    const start = code.indexOf("{", idx);
    const end = matchBalanced(code, start, "{", "}");
    const block = code.slice(start, end + 1);
    const type = /type:\s*"([^"]+)"/.exec(block)?.[1] ?? "unknown";
    const namesKey = block.indexOf("names:");
    const arrStart = namesKey < 0 ? -1 : block.indexOf("[", namesKey);
    const arrEnd = arrStart < 0 ? -1 : matchBalanced(block, arrStart, "[", "]");
    let names = [];
    if (arrStart >= 0 && arrEnd > arrStart) {
      const raw = block.slice(arrStart, arrEnd + 1).trim();
      names = raw === "sizeFuncs" ? sizeFuncs : evalLiteral(raw);
    } else if (block.includes("names: sizeFuncs")) {
      names = sizeFuncs;
    }
    let props = {};
    const propsKey = block.indexOf("props:");
    if (propsKey >= 0) {
      const pStart = block.indexOf("{", propsKey);
      const pEnd = matchBalanced(block, pStart, "{", "}");
      if (pStart >= 0 && pEnd > pStart) {
        const propsText = block.slice(pStart, pEnd + 1).replace(/\/\/[^\n]*/g, "");
        props = evalLiteral(propsText);
      }
    }
    specs.push({
      type,
      names,
      numArgs: Number(props.numArgs ?? 0),
      numOptionalArgs: Number(props.numOptionalArgs ?? 0),
      argTypes: Array.isArray(props.argTypes) ? props.argTypes : [],
    });
    idx = end + 1;
  }
  return specs;
}

function parseSymbols() {
  const names = new Set();
  for (const match of code.matchAll(/defineSymbol\(([^;]*)\);/g)) {
    for (const str of match[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
      const value = JSON.parse(`"${str[1]}"`);
      if (value.startsWith("\\")) names.add(value);
    }
  }
  return names;
}

function parseMacros() {
  const argCounts = new Map();
  let idx = 0;
  while ((idx = code.indexOf("defineMacro(", idx)) >= 0) {
    const open = code.indexOf("(", idx);
    const close = matchBalanced(code, open, "(", ")");
    const call = code.slice(open + 1, close);
    const nameMatch = /^\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`)/.exec(call);
    if (!nameMatch) {
      idx = close + 1;
      continue;
    }
    const name = evalLiteral(nameMatch[1]);
    const rest = call.slice(nameMatch[0].length);
    const bodyMatch = /^\s*,\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`)/.exec(rest);
    let bodyText = rest;
    if (bodyMatch) {
      bodyText = evalLiteral(bodyMatch[1]);
    }
    let maxArgs = 0;
    for (const arg of bodyText.matchAll(/#(\d)/g)) {
      maxArgs = Math.max(maxArgs, Number(arg[1]));
    }
    if (typeof name === "string") {
      argCounts.set(name, Math.max(argCounts.get(name) ?? 0, maxArgs));
    }
    idx = close + 1;
  }
  return argCounts;
}

/**
 * Public command names only: single leading backslash, no internal `@`
 * markers, no `\\`-prefixed internal aliases, letters or one symbol character.
 */
function isPublicName(name) {
  if (typeof name !== "string") return false;
  if (!name.startsWith("\\") || name.startsWith("\\\\") || name.includes("@")) return false;
  const rest = name.slice(1);
  return /^[A-Za-z]+$/.test(rest) || rest.length === 1;
}

/**
 * Context-dependent commands that cannot follow the generic `{}` template
 * rules (approved product decisions):
 * - `\left` inserts a matched pair with the caret between the delimiters.
 * - `\bigl`-family inserts a delimiter directly (braces would be a parse error).
 * - `\right`, `\middle`, `\begin`, `\end`, `\htmlData` only complete the
 *   command name; they have no standalone preview.
 */
const SPECIAL_TEMPLATES = new Map([
  ["\\left", { template: "\\left( \\right)", cursorOffset: 7, sample: "\\left(x\\right)" }],
  ["\\right", { template: "\\right", cursorOffset: 6, sample: null }],
  ["\\middle", { template: "\\middle", cursorOffset: 7, sample: null }],
  ["\\begin", { template: "\\begin", cursorOffset: 6, sample: null }],
  ["\\end", { template: "\\end", cursorOffset: 4, sample: null }],
  ["\\htmlData", { template: "\\htmlData", cursorOffset: 9, sample: null }],
]);

const DELIM_SIZING = new Map([
  ["\\bigl", "("], ["\\Bigl", "("], ["\\biggl", "("], ["\\Biggl", "("],
  ["\\bigr", ")"], ["\\Bigr", ")"], ["\\biggr", ")"], ["\\Biggr", ")"],
  ["\\bigm", "|"], ["\\Bigm", "|"], ["\\biggm", "|"], ["\\Biggm", "|"],
  ["\\big", "("], ["\\Big", "("], ["\\bigg", "("], ["\\Bigg", "("],
]);
for (const [name, delimiter] of DELIM_SIZING) {
  const template = name + delimiter;
  SPECIAL_TEMPLATES.set(name, { template, cursorOffset: template.length, sample: template });
}

const ACCENT_COMMANDS = new Set([
  "\\'", "\\`", "\\^", "\\~", "\\=", "\\u", "\\.", "\\\"", "\\c", "\\r", "\\H", "\\v", "\\textcircled",
]);
for (const name of ACCENT_COMMANDS) {
  SPECIAL_TEMPLATES.set(name, {
    template: `${name}{}`,
    cursorOffset: name.length + 1,
    sample: `${name}{x}`,
  });
}

const INFIX_SAMPLES = new Map([
  ["\\over", "a\\over b"],
  ["\\choose", "a\\choose b"],
  ["\\atop", "a\\atop b"],
  ["\\brace", "a\\brace b"],
  ["\\brack", "a\\brack b"],
  ["\\above", "a\\above{1em}b"],
]);

const ARG_PLACEHOLDERS = {
  color: "{red}",
  size: "{1em}",
  url: "{https://example.com}",
  text: "{x}",
  raw: "{x}",
  hbox: "{x}",
  original: "{x}",
  primitive: "{(}",
  math: "{x}",
};

function placeholderForType(type) {
  return ARG_PLACEHOLDERS[type] ?? "{x}";
}

function renderCheck(source) {
  try {
    katex.renderToString(source, PREVIEW_OPTIONS);
    return true;
  } catch {
    return false;
  }
}

const functionSpecs = parseFunctions();
const symbolNames = parseSymbols();
const macroArgCounts = parseMacros();

const functionByName = new Map();
for (const spec of functionSpecs) {
  for (const name of spec.names) {
    if (isPublicName(name) && !functionByName.has(name)) {
      functionByName.set(name, spec);
    }
  }
}

const allNames = new Set();
for (const name of functionByName.keys()) allNames.add(name);
for (const name of macroArgCounts.keys()) if (isPublicName(name)) allNames.add(name);
for (const name of symbolNames) if (isPublicName(name)) allNames.add(name);

const warnings = [];
const entries = [];

for (const name of [...allNames].sort()) {
  let template;
  let cursorOffset;
  let sample;

  const special = SPECIAL_TEMPLATES.get(name);
  const fnSpec = functionByName.get(name);
  if (special) {
    ({ template, cursorOffset, sample } = special);
  } else if (fnSpec) {
    const numArgs = fnSpec.numArgs;
    template = name + "{}".repeat(numArgs);
    cursorOffset = numArgs > 0 ? name.length + 1 : name.length;
    if (INFIX_SAMPLES.has(name)) {
      sample = INFIX_SAMPLES.get(name);
    } else if (numArgs > 0) {
      const argTypes = fnSpec.argTypes.length
        ? fnSpec.argTypes
        : Array.from({ length: numArgs }, () => "math");
      let body = "";
      for (let i = 0; i < numArgs; i++) {
        body += placeholderForType(argTypes[i] ?? "math");
      }
      sample = name + body;
    } else {
      sample = name;
    }
  } else if (macroArgCounts.has(name)) {
    const numArgs = macroArgCounts.get(name);
    template = name + "{}".repeat(numArgs);
    cursorOffset = numArgs > 0 ? name.length + 1 : name.length;
    sample = numArgs > 0 ? name + "{x}".repeat(numArgs) : name;
  } else {
    template = name;
    cursorOffset = name.length;
    sample = name;
  }

  if (sample !== null && !renderCheck(sample)) {
    warnings.push(`preview dropped (cannot render standalone): ${name}  sample=${JSON.stringify(sample)}`);
    sample = null;
  }
  entries.push({ name, template, cursorOffset, sample });
}

const lines = [];
lines.push("// AUTO-GENERATED FILE - DO NOT EDIT BY HAND.");
lines.push(`// Source: katex@${katexPackage.version} (node_modules/katex/dist/katex.mjs).`);
lines.push("// Regenerate with: node packages/frontend/scripts/generate-latex-commands.mjs");
lines.push("");
lines.push("export interface LatexCommandDefinition {");
lines.push("  readonly name: string;");
lines.push("  /** Text inserted when the suggestion is accepted. `{}` marks an argument slot. */");
lines.push("  readonly template: string;");
lines.push("  /** Caret offset inside `template` after insertion. */");
lines.push("  readonly cursorOffset: number;");
lines.push("  /** KaTeX source used for the suggestion preview; null when it cannot render standalone. */");
lines.push("  readonly sample: string | null;");
lines.push("}");
lines.push("");
lines.push(`export const LATEX_COMMAND_CATALOG: readonly LatexCommandDefinition[] = [`);
for (const entry of entries) {
  lines.push(`  ${JSON.stringify(entry)},`);
}
lines.push("];");
lines.push("");
fs.writeFileSync(outputPath, lines.join("\n"), "utf8");

const withArgs = entries.filter((entry) => entry.template.includes("{}"));
const noPreview = entries.filter((entry) => entry.sample === null);
console.log(`Wrote ${entries.length} commands to ${path.relative(repoRoot, outputPath)}`);
console.log(`  with {}-template: ${withArgs.length}; without preview: ${noPreview.length}`);
console.log(`  warnings: ${warnings.length}`);
for (const warning of warnings) console.log(`  - ${warning}`);
