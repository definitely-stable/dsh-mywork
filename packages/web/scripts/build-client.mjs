#!/usr/bin/env node
/**
 * Build the browser half after the package's host build.
 *
 * WHY A SEPARATE STEP (defect R-08). Every `tsdown.config.ts` in this workspace
 * sets `clean: true`, so the host build wipes `lib/` before it writes. The
 * browser half is built here, AFTER that clean, and the package's `build`
 * script chains the two with `&&`: `corepack pnpm -r run build` cannot produce
 * a package whose `lib/client.js` is missing.
 *
 * WHAT IT EMITS. `lib/client.js` is a classic script the page module system
 * evaluates, never an ES module (`scripts/publint-all.ts` in the platform). It
 * is the same artifact the platform's own client preset produces
 * (`packages/client/tsdown.client.ts`): a CJS bundle whose first line is the
 * `window.__ModuleLoader__.load({ id, factory: (require) => {` registration and
 * whose externals are resolved through the injected `require` — the page module
 * table. Only baseline `PLATFORM_MODULES` words may stay external; anything
 * else must be inlined, and a cross-plugin `@deepseek-ai/*` value import is
 * refused here, at build time, instead of failing in the page.
 *
 * The type face (`src/client/face.d.ts`) is copied to `lib/types/client`.
 */

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'tsdown'

/** Package root (`packages/web`). */
const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The plugin id: the bare package name (`B-24`). */
const PLUGIN_ID = '@dsh-mywork/web'

/**
 * The page module table's baseline words (`packages/client/web/src/platform.ts`
 * PLATFORM_MODULES in the platform). This package declares no
 * `dsh.client.external`, so these are the only specifiers that may stay
 * `require` calls.
 */
export const PLATFORM_MODULES = Object.freeze([
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
])

const external = new Set(PLATFORM_MODULES)

await build({
  config: false,
  cwd: packageDir,
  logLevel: 'warn',
  entry: { client: 'src/client/index.ts' },
  tsconfig: join(packageDir, 'tsconfig.json'),
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  // The host build owns `lib/`; a clean here would wipe its output.
  clean: false,
  dts: false,
  sourcemap: false,
  minify: false,
  deps: {
    neverBundle: specifier => external.has(specifier),
    alwaysBundle: specifier => !external.has(specifier),
  },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  plugins: [{
    name: 'mywork-client-purity',
    resolveId(source) {
      if (!source.startsWith('@deepseek-ai/') || external.has(source)) return null
      throw new Error(
        `web: client bundle purity: "${source}" is not a baseline page module — `
        + 'cross-plugin value imports are forbidden; collaborate through cordis services',
      )
    },
  }],
  outputOptions: {
    entryFileNames: 'client.js',
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PLUGIN_ID)}, factory: (require) => {`,
    intro: 'var module = { exports: {} }; var exports = module.exports;',
    footer: 'return module.exports; } });',
  },
})

const bundlePath = join(packageDir, 'lib', 'client.js')
const bundle = readFileSync(bundlePath, 'utf8')
// The envelope is the whole point: a bundle that lost it would still be
// served and never register — the silent failure mode R-08 warns about.
if (!bundle.startsWith('window.__ModuleLoader__.load({')) {
  throw new Error(`web: ${bundlePath} does not open with the module-loader registration`)
}
for (const match of bundle.matchAll(/\brequire\((["'])([^"']+)\1\)/g)) {
  const specifier = match[2]
  if (specifier !== undefined && !external.has(specifier)) {
    throw new Error(`web: ${bundlePath} requires "${specifier}", which the page module table cannot answer`)
  }
}

const faceTarget = join(packageDir, 'lib', 'types', 'client', 'index.d.ts')
mkdirSync(dirname(faceTarget), { recursive: true })
copyFileSync(join(packageDir, 'src', 'client', 'face.d.ts'), faceTarget)
console.log(`web: wrote lib/client.js (${bundle.length} bytes) and lib/types/client/index.d.ts`)
