import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

// D13/D30. Build only: the dev server needs inline scripts for hot reload.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "connect-src 'self'",
  "img-src 'self' blob: data:",
  "font-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

const csp: Plugin = {
  name: 'openink-csp',
  apply: 'build',
  transformIndexHtml: () => [
    { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP }, injectTo: 'head-prepend' },
  ],
}

export default defineConfig({
  base: './',
  build: { sourcemap: false },
  plugins: [
    react(),
    tailwindcss(),
    csp,
    VitePWA({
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
      },
    }),
  ],
})
