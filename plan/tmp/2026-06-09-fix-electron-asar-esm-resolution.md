# Fix: ESM bare specifier resolution fails in packaged Electron app

## Context

When the Windows ZIP package is extracted and run, the Electron app crashes with:
```
ERR_MODULE_NOT_FOUND: Cannot find package '@knowledge-world/backend'
imported from app.asar/packages/electron/dist/ipc-handlers.js
```

**Root cause**: Node's ESM resolver for bare specifiers (like `@knowledge-world/backend/dist/services/map-service.js`) walks up the directory tree from the importing file looking for `node_modules/@knowledge-world/backend/package.json`. Inside the asar, this resolution chain fails because:

1. The asar contains `packages/backend/dist/**` but NOT `packages/backend/package.json`
2. The asar's `/node_modules/` only has `remark-gfm` deps (no `@knowledge-world/`)
3. The `resources/node_modules/` (extraResources) has symlinks for `@knowledge-world/*`, but Node's ESM resolver can't reach `resources/node_modules/` from inside the asar
4. The symlinks in `resources/node_modules/@knowledge-world/backend -> ../../packages/backend` are broken anyway (target is inside the asar)

Third-party packages (`fs-extra`, `ai`, `zod`, `dotenv`, `fastify`, etc.) have the same problem — they're in `resources/node_modules/` outside the asar, unreachable by Node's ESM resolver from code inside the asar.

## Fix

Move ALL runtime `node_modules/` **inside the asar** instead of `extraResources`. This way Node's ESM resolver can find both `@knowledge-world/*` and third-party packages from within the asar.

### Changes

#### 1. `packages/electron/electron-builder.yml`

- **Remove** the `extraResources` block that copies `node_modules/` to `resources/`
- **Remove** the `extraResources` entry for `preload.js` (preload stays outside asar, handled differently)
- **Add** `node_modules/` to the `files` config with exclusion filters mirroring the current `extraResources` filter (exclude dev/test/build packages)
- **Add** `packages/backend/package.json` and `packages/shared/package.json` to `files` (needed by ESM resolver for `@knowledge-world/*` bare specifiers when resolving via symlink)
- **Keep** `asar: true`
- **Add** `preload.js` via `extraResources` (single file, not the whole node_modules)

The `files` section becomes:
```yaml
files:
  - packages/electron/dist/**/*
  - packages/frontend/dist/**/*
  - packages/backend/dist/**/*
  - packages/shared/dist/**/*
  - packages/backend/package.json
  - packages/shared/package.json
  - package.json
  - node_modules/**/*
  # --- Exclusions (same as current extraResources filter) ---
  - "!**/node_modules/.cache"
  - "!**/test*"
  - "!**/*.test.*"
  - "!**/*.md"
  - "!**/*.map"
  - "!**/*.ts"
  - "!**/*.d.ts"
  - "!**/*.tsbuildinfo"
  - "!**/LICENSE*"
  - "!**/CHANGELOG*"
  # --- Build tool packages (not needed at runtime) ---
  - "!app-builder-bin/**"
  - "!app-builder-lib/**"
  - "!7zip-bin/**"
  - "!electron/**"
  - "!electron-builder/**"
  - "!@electron/**"
  - "!typescript/**"
  - "!vite/**"
  - "!@vitejs/**"
  - "!vitest/**"
  - "!@vitest/**"
  - "!esbuild/**"
  - "!@esbuild/**"
  - "!@babel/**"
  - "!@rollup/**"
  - "!rollup/**"
  - "!caniuse-lite/**"
  - "!postcss/**"
  - "!playwright/**"
  - "!playwright-core/**"
  - "!@playwright/**"
  - "!@testing-library/**"
  - "!jsdom/**"
  - "!@types/**"
  - "!node-gyp/**"
  - "!@develar/**"
  - "!@malept/**"
  - "!@csstools/**"
  - "!@pkgjs/**"
  - "!@npmcli/**"
  - "!**/*.test.*"
  - "!**/test-*"

extraResources:
  # Preload script outside asar (CJS requirement for Electron renderer)
  - from: packages/electron/dist/preload.js
    to: preload.js
```

#### 2. `packages/electron/src/main.ts`

Update `preloadPath()` — the logic already handles both local and packaged paths. No change needed (it already falls back to `process.resourcesPath/preload.js`).

#### 3. `packages/electron/src/main.ts` — `monorepoRoot` fix

The current `monorepoRoot` resolves to `../../..` from `__dirname` (packages/electron/dist). In the packaged asar, this path would be `app.asar/../../..` which doesn't point to anything useful. The `.env` loading and `data-default-backup` lookups should be skipped in production (they already fail gracefully via try/catch, but let's make it explicit).

## Verification

1. `npm run build` — full compilation passes
2. `npm test` — mock tests pass (packages/backend)
3. Rebuild Windows ZIP: `npx electron-builder --win zip --x64 --config packages/electron/electron-builder.yml`
4. Extract the ZIP and verify directory structure: `resources/app.asar/node_modules/@knowledge-world/` exists
5. Run `KnowledgeWorld.exe` — app launches without `ERR_MODULE_NOT_FOUND`

## Risk

- **Archive size**: node_modules inside asar may increase the ZIP slightly (currently `extraResources` also includes them, just outside asar). The asar itself compresses well, so net ZIP size should be similar.
- **Symlink dereferencing**: electron-builder should dereference the `@knowledge-world/*` symlinks when including them in the asar (it already does this for the remark-gfm packages in the current build). Need to verify after rebuild.
- If symlinks are NOT dereferenced: we'd need to add explicit copy entries in `files` for `packages/backend/dist/**` → `node_modules/@knowledge-world/backend/dist/**`, etc. But this is unlikely — electron-builder handles symlinks.
