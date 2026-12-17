#!/usr/bin/env node

/**
 * provision-playwright-runtime.mjs — project-local Playwright Chromium runtime.
 *
 * Why this exists:
 *   Playwright's default browser cache is per-user (%LOCALAPPDATA%\ms-playwright on
 *   Windows). That is shared across projects and Playwright versions, so a machine
 *   can have the "wrong" revision and every caller fails with:
 *     browserType.launch: Executable doesn't exist at ...chromium_headless_shell-<rev>...
 *
 *   This script pins the browser to the project:
 *     - reads the Playwright version from packages/backend/package.json
 *     - reads the required revision from playwright-core/browsers.json
 *     - installs chromium headless shell into vendor/ms-playwright
 *     - writes browser-runtime.json (version/revision/platform/arch/exe path)
 *     - verifies the exe exists and can start (--version)
 *
 * Commands:
 *   node scripts/provision-playwright-runtime.mjs --target vendor/ms-playwright
 *   node scripts/provision-playwright-runtime.mjs --target vendor/ms-playwright --check-only
 *   node scripts/provision-playwright-runtime.mjs --target vendor/ms-playwright --from D:/other/vendor/ms-playwright
 *   node scripts/provision-playwright-runtime.mjs --target vendor/ms-playwright --force --prune
 *
 * Flags:
 *   --target <dir>     output dir (default: vendor/ms-playwright)
 *   --platform <name>  win32 | darwin | linux (default: host; only host is supported)
 *   --arch <name>      x64 | arm64 (default: host; only host is supported)
 *   --from <dir>       copy an existing runtime instead of downloading
 *   --check-only       verify only; never download/write
 *   --if-missing       no-op when a valid runtime already exists
 *   --force            re-download/re-copy even when valid
 *   --prune            remove stale chromium_headless_shell-* dirs in target
 *   --help             show this help
 *
 * Environment:
 *   KW_SKIP_BROWSER_PROVISION=1   make --if-missing a no-op (CI that provisions separately)
 *   PLAYWRIGHT_DOWNLOAD_HOST      optional mirror, forwarded to Playwright CLI
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BACKEND_PKG = path.join(ROOT, "packages", "backend", "package.json");
const DEFAULT_TARGET = path.join(ROOT, "vendor", "ms-playwright");
const MANIFEST_NAME = "browser-runtime.json";
const BROWSER_NAME = "chromium-headless-shell";

/** Relative executable paths inside the revision dir, keyed by `${platform}-${arch}`. */
const EXECUTABLE_PATHS = {
  "win32-x64": ["chrome-headless-shell-win64", "chrome-headless-shell.exe"],
  "darwin-arm64": ["chrome-headless-shell-mac-arm64", "chrome-headless-shell"],
  "darwin-x64": ["chrome-headless-shell-mac-x64", "chrome-headless-shell"],
  "linux-x64": ["chrome-headless-shell-linux64", "chrome-headless-shell"],
  "linux-arm64": ["chrome-headless-shell-linux64", "chrome-headless-shell"],
};

function fail(message) {
  console.error(`\n[provision-playwright] ERROR: ${message}\n`);
  process.exit(1);
}

function info(message) {
  console.log(`[provision-playwright] ${message}`);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    fail(`cannot read JSON: ${file}\n${err instanceof Error ? err.message : String(err)}`);
  }
}

function parseArgs(argv) {
  const args = {
    target: DEFAULT_TARGET,
    platform: process.platform,
    arch: process.arch,
    from: null,
    checkOnly: false,
    ifMissing: false,
    force: false,
    prune: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--target":
        args.target = path.resolve(ROOT, argv[++i] ?? "");
        break;
      case "--platform":
        args.platform = argv[++i] ?? "";
        break;
      case "--arch":
        args.arch = argv[++i] ?? "";
        break;
      case "--from":
        args.from = path.resolve(ROOT, argv[++i] ?? "");
        break;
      case "--check-only":
        args.checkOnly = true;
        break;
      case "--if-missing":
        args.ifMissing = true;
        break;
      case "--force":
        args.force = true;
        break;
      case "--prune":
        args.prune = true;
        break;
      case "--help":
      case "-h":
        console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0]);
        process.exit(0);
        break;
      default:
        fail(`unknown argument: ${a}`);
    }
  }
  return args;
}

/** Resolve a package's package.json (works for hoisted and nested installs). */
function resolvePackageJson(name) {
  const requireFromRoot = createRequire(path.join(ROOT, "package.json"));
  try {
    return requireFromRoot.resolve(`${name}/package.json`);
  } catch (err) {
    fail(
      `cannot resolve ${name}/package.json. Run "npm install" first.\n` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function readPinnedPlaywrightVersion() {
  const pkg = readJson(BACKEND_PKG);
  const version = pkg?.dependencies?.playwright ?? pkg?.devDependencies?.playwright;
  if (typeof version !== "string" || version.length === 0) {
    fail(`packages/backend/package.json has no playwright version`);
  }
  return version;
}

function readBrowserDescriptor(playwrightCoreDir) {
  const browsersJson = path.join(playwrightCoreDir, "browsers.json");
  const data = readJson(browsersJson);
  const descriptor = (data?.browsers ?? []).find((b) => b?.name === BROWSER_NAME);
  if (!descriptor || typeof descriptor.revision !== "string") {
    fail(`${browsersJson} has no ${BROWSER_NAME} revision`);
  }
  return {
    revision: descriptor.revision,
    browserVersion: typeof descriptor.browserVersion === "string" ? descriptor.browserVersion : null,
  };
}

function executableRelPath(revision, platform, arch) {
  const rel = EXECUTABLE_PATHS[`${platform}-${arch}`];
  if (!rel) {
    fail(`unsupported platform/arch: ${platform}-${arch}`);
  }
  return path.posix.join(`chromium_headless_shell-${revision}`, ...rel.map((p) => p.replace(/\\/g, "/")));
}

function expectedExecutable(target, revision, platform, arch) {
  const rel = EXECUTABLE_PATHS[`${platform}-${arch}`];
  if (!rel) fail(`unsupported platform/arch: ${platform}-${arch}`);
  return path.join(target, `chromium_headless_shell-${revision}`, ...rel);
}

function readManifest(target) {
  const file = path.join(target, MANIFEST_NAME);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function fileLooksExecutable(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size > 1024 * 1024; // a real browser exe is >1MB
  } catch {
    return false;
  }
}

/** Run `<exe> --version`; returns {ok, output}. */
function verifyExecutable(file) {
  const result = spawnSync(file, ["--version"], {
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return {
    ok: result.status === 0 && output.length > 0,
    status: result.status,
    output,
  };
}

function inspectRuntime(target, expected) {
  const problems = [];
  const manifest = readManifest(target);
  const exe = expectedExecutable(target, expected.revision, expected.platform, expected.arch);

  if (!fs.existsSync(target)) {
    problems.push(`target directory does not exist: ${target}`);
  }
  if (!fileLooksExecutable(exe)) {
    problems.push(`expected executable missing or too small: ${exe}`);
  }
  if (manifest === null) {
    problems.push(`manifest missing: ${path.join(target, MANIFEST_NAME)}`);
  } else {
    if (manifest.playwrightVersion !== expected.playwrightVersion) {
      problems.push(
        `manifest playwrightVersion=${String(manifest.playwrightVersion)} != package.json ${expected.playwrightVersion}`,
      );
    }
    if (manifest.revision !== expected.revision) {
      problems.push(
        `manifest revision=${String(manifest.revision)} != browsers.json ${expected.revision}`,
      );
    }
    if (manifest.platform !== expected.platform || manifest.arch !== expected.arch) {
      problems.push(
        `manifest platform/arch=${String(manifest.platform)}-${String(manifest.arch)} != ${expected.platform}-${expected.arch}`,
      );
    }
  }

  // Detect the common "wrong revision present" case explicitly.
  if (fs.existsSync(target)) {
    const found = fs
      .readdirSync(target, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith("chromium_headless_shell-"))
      .map((e) => e.name.replace("chromium_headless_shell-", ""))
      .sort();
    if (found.length > 0 && !found.includes(expected.revision)) {
      problems.push(
        `revision mismatch: found [${found.join(", ")}], expected ${expected.revision}`,
      );
    }
  }

  return { ok: problems.length === 0, problems, manifest, exe };
}

function writeManifest(target, expected, source) {
  const rel = executableRelPath(expected.revision, expected.platform, expected.arch);
  const manifest = {
    schemaVersion: 1,
    browser: BROWSER_NAME,
    playwrightVersion: expected.playwrightVersion,
    revision: expected.revision,
    platform: expected.platform,
    arch: expected.arch,
    executableRelPath: rel,
    installedAt: new Date().toISOString(),
    source,
  };
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifest;
}

function pruneStale(target, revision) {
  if (!fs.existsSync(target)) return;
  const keep = `chromium_headless_shell-${revision}`;
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("chromium_headless_shell-")) continue;
    if (entry.name === keep) continue;
    const stale = path.join(target, entry.name);
    info(`pruning stale runtime: ${stale}`);
    fs.rmSync(stale, { recursive: true, force: true });
  }
}

function installWithPlaywrightCli(target, playwrightDir) {
  const cli = path.join(playwrightDir, "cli.js");
  if (!fs.existsSync(cli)) {
    fail(`playwright CLI not found: ${cli}`);
  }
  info(`installing ${BROWSER_NAME} into ${target}`);
  const result = spawnSync(process.execPath, [cli, "install", "--only-shell", "chromium"], {
    cwd: ROOT,
    stdio: "inherit",
    env: {
      ...process.env,
      PLAYWRIGHT_BROWSERS_PATH: target,
    },
  });
  if (result.status !== 0) {
    fail(
      `Playwright browser download failed (exit ${String(result.status)}).\n` +
        `If the default CDN is unreachable, set PLAYWRIGHT_DOWNLOAD_HOST (e.g. a mirror) and retry, ` +
        `or copy an existing runtime with --from <dir>.`,
    );
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.platform !== process.platform || args.arch !== process.arch) {
    fail(
      `cross-platform provisioning is not supported: host=${process.platform}-${process.arch}, ` +
        `requested=${args.platform}-${args.arch}. Run on the target platform (or use --from).`,
    );
  }

  const pinnedVersion = readPinnedPlaywrightVersion();
  const playwrightPkgJson = resolvePackageJson("playwright");
  const playwrightDir = path.dirname(playwrightPkgJson);
  const installedVersion = readJson(playwrightPkgJson)?.version;

  if (installedVersion !== pinnedVersion) {
    fail(
      `installed playwright ${String(installedVersion)} != pinned ${pinnedVersion}. ` +
        `Run "npm install" first (do not use --omit=dev).`,
    );
  }

  const playwrightCorePkgJson = resolvePackageJson("playwright-core");
  const playwrightCoreDir = path.dirname(playwrightCorePkgJson);
  const descriptor = readBrowserDescriptor(playwrightCoreDir);

  const expected = {
    playwrightVersion: pinnedVersion,
    revision: descriptor.revision,
    platform: args.platform,
    arch: args.arch,
  };

  info(
    `playwright=${pinnedVersion} revision=${descriptor.revision}` +
      (descriptor.browserVersion ? ` browser=${descriptor.browserVersion}` : "") +
      ` host=${args.platform}-${args.arch}`,
  );

  if (args.checkOnly) {
    const result = inspectRuntime(args.target, expected);
    if (!result.ok) {
      console.error(`[provision-playwright] CHECK FAILED: ${args.target}`);
      for (const p of result.problems) console.error(`  - ${p}`);
      console.error(
        `\nFix: node scripts/provision-playwright-runtime.mjs --target ${path.relative(ROOT, args.target) || args.target}`,
      );
      process.exit(1);
    }
    const version = verifyExecutable(result.exe);
    if (!version.ok) {
      console.error(`[provision-playwright] CHECK FAILED: exe cannot start: ${result.exe}`);
      console.error(`  ${version.output}`);
      process.exit(1);
    }
    info(`CHECK OK: ${result.exe} (${version.output.split("\n")[0]})`);
    process.exit(0);
  }

  if (args.ifMissing && process.env.KW_SKIP_BROWSER_PROVISION === "1") {
    info("KW_SKIP_BROWSER_PROVISION=1 — skipping");
    process.exit(0);
  }

  const existing = inspectRuntime(args.target, expected);
  if (!args.force && existing.ok) {
    const version = verifyExecutable(existing.exe);
    if (version.ok) {
      if (args.prune) pruneStale(args.target, expected.revision);
      info(`already provisioned: ${existing.exe} (${version.output.split("\n")[0]})`);
      process.exit(0);
    }
    info(`existing runtime exists but cannot start; reinstalling: ${version.output}`);
  }

  fs.mkdirSync(args.target, { recursive: true });

  if (args.from) {
    if (!fs.existsSync(args.from)) {
      fail(`--from directory does not exist: ${args.from}`);
    }
    info(`copying runtime from ${args.from} -> ${args.target}`);
    const fromBase = path.basename(args.from);
    if (fromBase.startsWith("chromium_headless_shell-")) {
      // Allow --from to point at the revision dir itself.
      fs.cpSync(args.from, path.join(args.target, fromBase), { recursive: true, force: true });
    } else {
      fs.cpSync(args.from, args.target, { recursive: true, force: true });
    }
  } else {
    installWithPlaywrightCli(args.target, playwrightDir);
  }

  const afterCopy = inspectRuntime(args.target, expected);
  // A fresh install has no manifest yet; that is expected. The manifest is
  // written below, then the full check runs once more.
  const recovered =
    !afterCopy.ok &&
    afterCopy.problems.length === 1 &&
    afterCopy.problems[0].startsWith("manifest missing:");
  if (!afterCopy.ok && !recovered) {
    fail(
      `runtime is incomplete after provisioning:\n${afterCopy.problems.map((p) => `  - ${p}`).join("\n")}`,
    );
  }

  const version = verifyExecutable(afterCopy.exe);
  if (!version.ok) {
    fail(`provisioned exe cannot start: ${afterCopy.exe}\n${version.output}`);
  }

  if (args.prune) {
    pruneStale(args.target, expected.revision);
  }

  const manifest = writeManifest(args.target, expected, args.from ? "copy" : "download");
  const finalCheck = inspectRuntime(args.target, expected);
  if (!finalCheck.ok) {
    fail(
      `runtime manifest check failed:\n${finalCheck.problems.map((p) => `  - ${p}`).join("\n")}`,
    );
  }

  info(`OK: ${afterCopy.exe} (${version.output.split("\n")[0]})`);
  info(`manifest: ${path.join(args.target, MANIFEST_NAME)}`);
  info(JSON.stringify(manifest, null, 2));
}

main();
