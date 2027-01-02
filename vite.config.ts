import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

// As the disk spells it: from a shell in c:\, not C:\, Vite takes node_modules to be outside the project, leaves the
// fonts out of the build and writes their paths on this machine into the CSS.
const ROOT = realpathSync.native(fileURLToPath(new URL('.', import.meta.url)))
const here = (path: string) => join(ROOT, path)

// D13/D30. Build only: the dev server needs inline scripts for hot reload. Only send.html (D90) and courier.html (D97) may connect anywhere else.
const SENDS_TO = 'https://gmail.googleapis.com https://graph.microsoft.com https://login.microsoftonline.com'
const policy = (connect: string) => [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  `connect-src ${connect}`,
  "img-src 'self' blob: data:",
  "font-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

// The courier shows nothing and runs one script.
const courierPolicy = (server: string) => `default-src 'none'; script-src 'self'; connect-src ${server}; object-src 'none'; base-uri 'none'; form-action 'none'`

const csp = (server: string): Plugin => ({
  name: 'openink-csp',
  apply: 'build',
  transformIndexHtml: (_, { path }) => {
    const content = path === '/courier.html' ? courierPolicy(server) : policy(path === '/send.html' ? SENDS_TO : "'self'")
    return [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content }, injectTo: 'head-prepend' }]
  },
})

/** Where links are kept (Phase 8), or nothing: then there is no courier.html and no button for a link. */
function linkServer(mode: string) {
  const server = loadEnv(mode, ROOT, 'VITE_').VITE_LINK_SERVER
  if (!server) return ''
  // It goes into a policy, so nothing but an origin may get by.
  if (URL.parse(server)?.origin !== server || !/^https:|^http:\/\/localhost:/.test(server)) throw new Error('VITE_LINK_SERVER has to be an https origin, with nothing after it')
  return server
}

// D30: pdf.js reads CMaps, standard fonts and its image decoders from our own origin, under pdfjs/. Its ICC
// (qcms) and scripting (quickjs) wasm are never used, and the wasm is always allowed, so its fallbacks are left out.
const PDFJS = here('node_modules/pdfjs-dist/')
const pdfjsFiles = ['cmaps', 'standard_fonts', 'wasm'].flatMap((dir) =>
  readdirSync(PDFJS + dir)
    .filter((name) => !/qcms|quickjs|\.js$/i.test(name))
    .map((name) => `${dir}/${name}`),
)

const pdfjsData: Plugin = {
  name: 'openink-pdfjs-data',
  configureServer(server) {
    server.middlewares.use('/pdfjs/', (request, response, next) => {
      const file = decodeURIComponent(new URL(request.url ?? '', 'http://dev').pathname.slice(1))
      if (pdfjsFiles.includes(file)) response.end(readFileSync(PDFJS + file))
      else next()
    })
  },
  generateBundle() {
    for (const file of pdfjsFiles) {
      this.emitFile({ type: 'asset', fileName: `pdfjs/${file}`, source: readFileSync(PDFJS + file) })
    }
  },
}

// The browser checks build test/e2e's pages in this mode, with the policy and everything else above, and serve
// them with vite preview. They sit at the top of test/out/harness, as index.html does in dist.
const harness = {
  root: here('test/e2e'),
  build: {
    outDir: here('test/out/harness'),
    emptyOutDir: true,
    rolldownOptions: { input: ['render', 'sign', 'store'].map((page) => here(`test/e2e/${page}.html`)) },
  },
}

// D43: vendor code, pdf.js's workers included, logs what it reads from a PDF; no chunk keeps a console call.
const minify = { compress: { dropConsole: true, dropDebugger: true }, mangle: true }

export default defineConfig(({ mode }) => ({
  root: ROOT,
  base: './',
  resolve: { alias: { '@': here('src') } },
  define: { 'import.meta.env.VITE_VERSION': JSON.stringify(JSON.parse(readFileSync(here('package.json'), 'utf8')).version) },
  ...(mode === 'harness' && { root: harness.root }),
  build: {
    sourcemap: false,
    assetsInlineLimit: 0, // a small font would go into the CSS as a data: URL, which the policy refuses
    ...(mode === 'harness' && harness.build),
    rolldownOptions: { input: ['index', 'send', 'privacy', ...(linkServer(mode) ? ['courier'] : [])].map((page) => here(`${page}.html`)), ...(mode === 'harness' && harness.build.rolldownOptions), output: { minify } },
  },
  worker: { format: 'es' as const, rolldownOptions: { output: { minify } } },
  plugins: [
    react(),
    tailwindcss(),
    csp(linkServer(mode)),
    pdfjsData,
    VitePWA({
      strategies: 'injectManifest',
      srcDir: here('src'), // the harness has another root
      filename: 'sw.ts',
      registerType: 'prompt',
      injectRegister: false,
      manifest: {
        name: 'OpenInk',
        short_name: 'OpenInk',
        description: 'Edit and sign PDFs on your own device.',
        display: 'standalone',
        start_url: './',
        background_color: '#F7F7F5',
        theme_color: '#F7F7F5',
        icons: [
          { src: 'icon.svg', sizes: 'any', type: 'image/svg+xml' },
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      // Everything the build wrote works offline, so nothing has to be remembered here.
      injectManifest: { globPatterns: ['**/*'] },
      integration: {
        // D48: each file goes to the worker with its SHA-256, so it keeps exactly this build or nothing.
        beforeBuildServiceWorker({ injectManifest }) {
          injectManifest.additionalManifestEntries = [] // the web manifest, which the pattern finds as well
          injectManifest.manifestTransforms = [
            (entries) => ({
              // Cloudflare reads _headers and _redirects and serves neither, and one missing file stops the install.
              manifest: entries.filter(({ url }) => !url.startsWith('_')).map(({ url, size }) => {
                const contents = readFileSync(join(injectManifest.globDirectory, url))
                return { url, size, revision: `sha256-${createHash('sha256').update(contents).digest('base64')}` }
              }),
            }),
          ]
        },
      },
    }),
  ],
}))
