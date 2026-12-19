import { finishAndClose } from '@/lib/store'

// Offline and updates (D14, D31, D48). sw.ts keeps a copy of the app. A newer one downloads in the background and
// waits; when the person asks for it, every open tab finishes its writes first, then they all switch together.

/** A newer OpenInk: none, one ready when the person is, one being switched to, or one a change here must be saved for. */
export type Update = 'none' | 'ready' | 'updating' | 'unsaved'

// Every tab shares this lock until it has finished its writes, so holding it alone means they all have. A tab that
// closes or crashes lets go by itself.
const LOCK = 'openink-tabs'

let update: Update = 'none'
let tabs: BroadcastChannel | undefined
let letGo = () => {}
const listeners = new Set<() => void>()

// Whether this tab can go: false while a change can't be saved, which the person is told, to ask again once it can.
// Storage that fails here is closed already, with nothing left to finish.
async function finish() {
  const finished = await finishAndClose().catch(() => true)
  if (!finished) setUpdate('unsaved')
  return finished
}
const reload = () => void finish().then((finished) => finished && window.location.reload())

const setUpdate = (next: Update) => {
  update = next
  for (const listener of listeners) listener()
}

export const getUpdate = () => update
export const onUpdate = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** Hides the notice until the page next loads, or a still newer version arrives. */
export const later = () => setUpdate('none')

/** Switches every open tab to the new version. */
export function updateNow() {
  switchOver()
  tabs?.postMessage('update')
}

// Every tab does the same, so it doesn't matter if the one that was asked is closed meanwhile.
function switchOver() {
  if (update === 'updating') return
  setUpdate('updating')
  const asking = new AbortController()
  const alone = navigator.locks.request(LOCK, { signal: asking.signal }, async () => {
    const waiting = (await navigator.serviceWorker.getRegistration())?.waiting
    if (!waiting) return reload()
    waiting.postMessage('activate')
    await new Promise(() => {}) // held until this page reloads, when the new worker takes over
  })
  alone.catch(() => {}) // taken back, below
  void finish().then((finished) => (finished ? letGo() : asking.abort()))
}

// The worker answers only for its own version's files, and the name of the page's script changes with every version.
const sameVersion = () =>
  fetch(document.querySelector<HTMLScriptElement>('script[type=module]')!.src).then(
    ({ ok }) => ok,
    () => false,
  )

/** Keeps OpenInk on this device for use offline, and watches for a newer version. */
export async function startOffline() {
  const { serviceWorker } = navigator
  if (!import.meta.env.PROD || !serviceWorker) return

  // A new version took over. Writes are finished first here too: a tab opened after the others were asked to switch
  // wasn't asked. The first worker ever takes over a page that is already its version, unless a deploy came between.
  let controlled = serviceWorker.controller !== null
  serviceWorker.addEventListener('controllerchange', () => {
    if (controlled || update === 'updating') reload()
    else void sameVersion().then((same) => same || reload())
    controlled = true
  })

  // In this order, so a tab that shares the lock is always one that hears the message.
  tabs = new BroadcastChannel('openink-update')
  tabs.addEventListener('message', switchOver)
  const agreed = new Promise<void>((resolve) => (letGo = resolve))
  void navigator.locks.request(LOCK, { mode: 'shared' }, () => agreed)

  // Refused in some private windows; OpenInk then works online only.
  const registration = await serviceWorker.register('sw.js').catch(() => undefined)
  if (!registration) return
  const look = () => {
    if (registration.waiting && registration.active && update === 'none') setUpdate('ready')
  }
  const watch = () => registration.installing?.addEventListener('statechange', look)
  registration.addEventListener('updatefound', watch)
  watch()
  look()
}
