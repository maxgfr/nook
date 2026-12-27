// `vitest/config` re-exports Vite's `defineConfig` while also accepting the
// `test` key, which keeps the project's configuration in a single file.
import { execSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'
import { localkeepCourier } from 'localkeep/vite'
import {
  OPEN_DOCUMENT,
  OPEN_FRAME,
  OPEN_IMG,
  STRICT_DOCUMENT,
  STRICT_FRAME,
  STRICT_IMG,
  // The extension is spelled out because Vite's native config loader, which
  // becomes the default in a future major, does not resolve it otherwise.
} from './src/core/policy.ts'

/**
 * Path the site is served from: the root, on a domain of its own. A fork that
 * GitHub Pages serves under `/<repository>/` gets that path from the deployment
 * workflow, through the BASE environment variable.
 */
const BASE = process.env.BASE ?? '/'

/**
 * Content Security Policy.
 *
 * `connect-src 'none'` is the heart of the product's promise: the browser
 * refuses every outgoing request (fetch, XHR, WebSocket, EventSource, beacon).
 * Even if a dependency tried to call a server, the page cannot. Whoever sets up
 * a storage of their own is served by `localkeep.html`, a hidden frame with a
 * policy of its own.
 *
 * Injected only into the production build: the dev server needs a WebSocket
 * for hot reloading.
 *
 * `frame-ancestors` used to be in this list and has been removed. A `<meta>`
 * element cannot carry it — the specification excludes it along with `sandbox`
 * and `report-uri`, and Chrome logs an error and ignores it. It was therefore
 * doing nothing while looking like it was doing something, which is worse than
 * its absence. A static host cannot set response headers, so protection against
 * being framed is not available here at all; saying so is the honest option.
 * `scripts/check-no-network.mjs` now refuses any directive a `<meta>` cannot
 * enforce, so it cannot come back by accident.
 */
function policy(img: string, frame: string): string {
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "form-action 'none'",
    "connect-src 'none'",
    // `wasm-unsafe-eval` allows compiling WebAssembly, and nothing else — it
    // does NOT permit `eval()` or `new Function()`. All of Nook's cryptography
    // is pqbox, compiled to WebAssembly and bundled, and Chrome refuses to
    // compile it under `script-src 'self'` alone. The no-network promise rests
    // on `connect-src`, which is untouched.
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    img,
    frame,
    "media-src 'self' blob:",
    "font-src 'self'",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
  ].join('; ')
}

const STRICT_CSP = policy(STRICT_IMG, STRICT_FRAME)
const OPEN_CSP = policy(OPEN_IMG, OPEN_FRAME)

/**
 * Stand-in written into the built HTML, replaced once per document.
 *
 * Going through a placeholder rather than emitting two documents separately is
 * what makes the guarantee cheap to state and impossible to lose: both files
 * come from the same bytes, so they are identical everywhere except inside this
 * one attribute (and `NOINDEX`, below). Two policies assembled independently would drift the first
 * time someone edited one of them.
 */
const CSP_PLACEHOLDER = '__NOOK_CSP__'

/** Search engines get one address for the application: the strict document. */
const NOINDEX = '<meta name="robots" content="noindex" />'

/**
 * The two documents.
 *
 * `index.html` is the promise: no picture from the web, no frame, and nothing
 * can loosen it. `open-web.html` allows both, and the application closes back,
 * at boot, whichever of the two the user has not turned on — see
 * `src/core/policy.ts` for why that direction is the only one that works.
 *
 * The relaxed document is only ever reached by turning on a setting, and the
 * address bar keeps saying which one is in force.
 */
function contentSecurityPolicy(): Plugin {
  return {
    name: 'nook:csp',

    // The relaxed document does not exist as a file during development, and
    // there is no policy in dev anyway. Serving the same application under that
    // address keeps the setting testable with `pnpm dev`.
    configureServer(server) {
      server.middlewares.use((request, _response, next) => {
        if (request.url?.startsWith(`/${OPEN_DOCUMENT}`)) request.url = '/index.html'
        next()
      })
    },

    transformIndexHtml: {
      order: 'post',
      handler(html) {
        return {
          html,
          tags: [
            {
              tag: 'meta',
              attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP_PLACEHOLDER },
              injectTo: 'head-prepend',
            },
          ],
        }
      },
    },

    // `writeBundle` rather than `generateBundle`: the HTML has been through
    // every other plugin by then, and vite-plugin-pwa globs the output
    // directory from disk afterwards, so the second document is precached like
    // the first and the application still opens offline under either address.
    writeBundle(options) {
      const outDir = options.dir ?? 'dist'
      const template = readFileSync(join(outDir, STRICT_DOCUMENT), 'utf8')

      if (!template.includes(CSP_PLACEHOLDER)) {
        throw new Error(
          `The CSP placeholder is missing from ${STRICT_DOCUMENT}. The build would ship a document with no policy at all.`,
        )
      }

      writeFileSync(join(outDir, STRICT_DOCUMENT), template.replace(CSP_PLACEHOLDER, STRICT_CSP))
      writeFileSync(
        join(outDir, OPEN_DOCUMENT),
        template.replace(CSP_PLACEHOLDER, OPEN_CSP).replace('</head>', `  ${NOINDEX}\n  </head>`),
      )
    },
  }
}

/**
 * Modules removed from the bundle because they emit network requests.
 *
 * Disabling them by configuration would not stop them being served; the
 * alias guarantees they do not exist in what the browser receives. See
 * `src/ui/editor/emoji-mart-absent.ts` for the full reasoning.
 */
const OFFLINE_STUB = new URL('./src/ui/editor/emoji-mart-absent.ts', import.meta.url).pathname

/**
 * What the built application calls itself.
 *
 * An offline application is the one kind that can be months out of date without
 * anybody noticing: the copy on a phone keeps working, so nothing ever forces
 * the question. The first thing needed to answer it is for the build to know,
 * and say, which build it is.
 *
 * The number comes from `package.json`, bumped by the release job in
 * `.github/workflows/deploy.yml` from the commit prefixes. The commit and the
 * date come from git — and the date is the **commit's**, not the build's. Two
 * builds of the same commit then produce the same bytes, so re-running a
 * deployment does not manufacture a version differing from the previous one only
 * by a timestamp, which every installed copy would announce as an update worth
 * taking.
 *
 * `.dockerignore` keeps `.git/` out of the image build context, so a container
 * build has no repository to ask. It says so rather than guessing;
 * `describeVersion` in `src/ui/app/version.ts` renders that case without
 * claiming a commit it does not have.
 */
function identity(): { version: string; commit: string; date: string } {
  const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
    version?: string
  }
  const version = manifest.version ?? '0.0.0'

  try {
    return {
      version,
      commit: git('rev-parse --short=7 HEAD'),
      date: git('log -1 --format=%cI'),
    }
  } catch {
    return {
      version,
      commit: process.env.GITHUB_SHA?.slice(0, 7) ?? 'unknown',
      date: new Date().toISOString(),
    }
  }
}

function git(command: string): string {
  return execSync(`git ${command}`, { stdio: ['ignore', 'pipe', 'ignore'] })
    .toString()
    .trim()
}

const APP = identity()

export default defineConfig({
  // Read by `src/ui/app/version.ts`, and declared for TypeScript in
  // `src/globals.d.ts`.
  define: {
    __APP_VERSION__: JSON.stringify(APP.version),
    __APP_COMMIT__: JSON.stringify(APP.commit),
    __APP_DATE__: JSON.stringify(APP.date),
  },
  base: BASE,
  resolve: {
    alias: {
      'emoji-mart': OFFLINE_STUB,
      '@emoji-mart/data': OFFLINE_STUB,
    },
  },
  plugins: [
    react(),
    tailwindcss(),
    contentSecurityPolicy(),
    // `localkeep.html` and its script: the one page that may send something, and
    // only sealed files, to the storage its reader has set up.
    localkeepCourier(),
    VitePWA({
      registerType: 'prompt',
      // `src/ui/app/updates.ts` does the registering, so the plugin must not
      // inject a second registration of its own. Its default (`auto`) emitted a
      // `registerSW.js` that started the worker and then had no opinion about
      // the update sitting in `waiting` — which is how an installed copy stayed
      // months behind while looking perfectly healthy.
      injectRegister: null,
      includeAssets: ['favicon.svg', 'apple-touch-icon.png'],
      manifest: {
        name: 'Nook — local notes',
        short_name: 'Nook',
        description:
          'Local-first note taking. Your data stays on your machine, unless you set up a storage of your own.',
        lang: 'en',
        id: BASE,
        start_url: BASE,
        scope: BASE,
        display: 'standalone',
        background_color: '#0b0c0e',
        theme_color: '#0b0c0e',
        icons: [
          { src: 'pwa-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'pwa-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'pwa-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // Everything is precached: the application must start with no network.
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
        // Except the page that copies the notes of the former address, and what
        // search engines read: they are not the application, so they are neither
        // precached nor answered with it.
        globIgnores: ['move.html', 'about/**', 'og.png'],
        navigateFallbackDenylist: [
          /\/move\.html/,
          /\/localkeep\.html/,
          /\/about(\/|$)/,
          /\/(robots\.txt|sitemap\.xml|og\.png)$/,
        ],
        // No runtime caching: there is nothing to go and fetch.
        runtimeCaching: [],
        navigateFallback: `${BASE}index.html`,
        cleanupOutdatedCaches: true,
      },
      devOptions: { enabled: false },
    }),
  ],
  build: {
    target: 'es2022',
    sourcemap: true,
    // Vite's module-preload polyfill calls `fetch()` for
    // browsers without `modulepreload`. No target of this project needs it,
    // and we prefer a bundle where the word `fetch` appears nowhere.
    modulePreload: { polyfill: false },
  },
  test: {
    environment: 'node',
    setupFiles: ['./vitest.setup.ts'],
    // Argon2id at pqbox's costs (64 MiB, three passes) takes about half a
    // second per derivation, and a share test derives up to three times: the
    // default five seconds is too close on a busy runner.
    testTimeout: 20_000,
    // The bump script is included because it decides a number nobody reads back
    // afterwards: an off-by-one there is only discovered by an interface
    // claiming a version that was never released.
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'scripts/**/*.test.mjs'],
  },
})
