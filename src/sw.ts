// Keeps a copy of the whole build so OpenInk opens offline, and answers for nothing else: a GET for one of its own
// files, or a visit to the app. Every other request is refused here, whatever made it (D30, D48), but for what
// send.html sends to Google and Microsoft (D90) and what courier.html asks the link server (D97).

import { LONGEST } from './lib/send/mail'

declare const self: ServiceWorkerGlobalScope & {
  /** Filled in by the build: every file it wrote, and the SHA-256 of what is in it (vite.config.ts). */
  __WB_MANIFEST: { url: string; revision: string }[]
}

const CACHE = 'openink'
const LINKS = import.meta.env.VITE_LINK_SERVER
const SENDS_TO = ['https://gmail.googleapis.com', 'https://graph.microsoft.com', 'https://login.microsoftonline.com']

interface File {
  /** Its address in the cache, which names its contents too, so two versions can sit side by side. */
  key: string
  integrity: string
}

const files = new Map(
  self.__WB_MANIFEST.map(({ url, revision }): [string, File] => {
    const address = new URL(url, self.location.href).href
    return [address, { key: `${address}?${encodeURIComponent(revision)}`, integrity: revision }]
  }),
)

// The hash is checked as it arrives, so a deploy caught halfway, with new and old files mixed, is never kept.
// Past the browser's own cache: when both use it for the same file at once, WebKit cuts the page's download short and says nothing (D87).
const download = (address: string, { integrity }: File) => fetch(address, { cache: 'no-store', integrity })

async function install() {
  const cache = await caches.open(CACHE)
  const kept = new Set((await cache.keys()).map(({ url }) => url))
  await Promise.all(
    [...files].map(async ([address, file]) => {
      if (kept.has(file.key)) return // unchanged since the last version
      const response = await download(address, file)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      await cache.put(file.key, response)
    }),
  )
}

async function activate() {
  const cache = await caches.open(CACHE)
  const old = (await cache.keys()).filter(({ url }) => ![...files.values()].some(({ key }) => key === url))
  // With a newer version already arriving, what isn't this one's may be that one's: it clears up when its turn comes.
  if (!self.registration.installing) await Promise.all(old.map((request) => cache.delete(request)))
  await self.clients.claim() // so the first visit works offline too, without a reload
}

async function isFrom(page: string, id: string) {
  const from = await self.clients.get(id)
  return !!from && from.url.split(/[?#]/)[0] === new URL(page, self.registration.scope).href
}

async function answer(request: Request, from: string): Promise<Response> {
  const url = new URL(request.url)
  if (SENDS_TO.includes(url.origin) && request.mode === 'cors' && (await isFrom('send.html', from))) {
    // Its own limit too: not every browser tells the worker that the page has given up.
    return fetch(request, { referrerPolicy: 'no-referrer', signal: AbortSignal.any([request.signal, AbortSignal.timeout(LONGEST)]) })
  }
  if (LINKS && url.origin === LINKS && request.mode === 'cors' && (await isFrom('courier.html', from))) {
    return fetch(request, { referrerPolicy: 'no-referrer', signal: AbortSignal.any([request.signal, AbortSignal.timeout(LONGEST)]) })
  }
  url.hash = ''
  if (request.mode === 'navigate') {
    url.search = '' // a link to the app may carry one; it goes no further
    if (url.href === self.registration.scope) url.pathname += 'index.html'
  }
  const file = files.get(url.href)
  if (request.method !== 'GET' || !file) return Response.error()
  const cache = await caches.open(CACHE)
  const copy = await cache.match(file.key)
  if (copy) return copy
  // Lost somehow: get it again and put it back. With no room to keep it, the page still gets it.
  const response = await download(url.href, file)
  if (response.ok) await cache.put(file.key, response.clone()).catch(() => {})
  return response
}

self.addEventListener('install', (event) => event.waitUntil(install()))
self.addEventListener('activate', (event) => event.waitUntil(activate()))
self.addEventListener('fetch', (event) => event.respondWith(answer(event.request, event.clientId)))
// Sent once every open tab has agreed to the new version (src/updates.ts).
self.addEventListener('message', (event) => {
  if (event.data === 'activate') event.waitUntil(self.skipWaiting())
})
