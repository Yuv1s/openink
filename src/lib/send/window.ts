import { LONGEST, type Mail, type Outcome, type Service } from './mail'

// The app's side of sending: it opens send.html and hands it one message, and hears how that went (D90, D92). Any page at
// yuv1s.github.io, another project's too, could listen in or answer first, so only OpenInk may be published there (D90).

export const CHANNEL = 'openink-send'
/** stopped: the person said no at the sign-in page. failed: something went wrong before anything was sent. */
export type Ended = Outcome | 'stopped' | 'failed'
/** `page` is one loaded send.html: a copied window has the same id, and must neither send too nor speak for the other. */
export type FromPage = { id: string; page: string } & ({ says: 'opened' | 'ready' } | { says: 'ended'; how: Ended })
/** Without the mail it only says that the app is waiting for this window. */
export interface FromApp {
  id: string
  page: string
  mail?: Mail
}

/** Public, and good only at `home`: Google and Microsoft send nobody's answer anywhere else. */
export const CLIENTS = {
  gmail: import.meta.env.VITE_GMAIL_CLIENT ?? '',
  outlook: import.meta.env.VITE_OUTLOOK_CLIENT ?? '',
}
const HOME = 'https://yuv1s.github.io/openink/'
const base = () => new URL('.', window.location.href)
/** Which can be sent from here. A copy of OpenInk somewhere else has neither. */
export const offered = () => (['gmail', 'outlook'] as const).filter((service) => CLIENTS[service] && (base().href === HOME || base().hostname === 'localhost'))

/**
 * Opens the sending page for one message. Gives nothing if the browser wouldn't open it. What it gives lets go of it: a
 * message that wasn't handed over yet isn't any more, and of one that was, nobody can tell how it ends.
 */
export function openSending(service: Service, { pdf, ...words }: Omit<Mail, 'pdf'> & { pdf?: Blob }, onHanded: () => void, onEnded: (how: Ended) => void) {
  const id = crypto.randomUUID()
  const channel = new BroadcastChannel(CHANNEL)
  let state: 'waiting' | 'handed' | 'ended' = 'waiting'
  let chosen = ''
  const end = (how: Ended) => {
    if (state === 'ended') return
    state = 'ended'
    channel.close()
    onEnded(how)
  }
  channel.onmessage = async ({ data }: MessageEvent<FromPage | FromApp>) => {
    if (data.id !== id || !('says' in data)) return
    if (data.says === 'ended') return state === 'handed' && data.page !== chosen ? undefined : end(data.how)
    if (data.says === 'opened') return state === 'waiting' ? channel.postMessage({ id, page: data.page } satisfies FromApp) : undefined
    const bytes = pdf && new Uint8Array(await pdf.arrayBuffer())
    if (state !== 'waiting') return // once
    state = 'handed'
    chosen = data.page
    onHanded()
    channel.postMessage({ id, page: chosen, mail: { ...words, pdf: bytes } } satisfies FromApp)
    setTimeout(end, LONGEST + 60_000, 'unclear') // for a window that ends without a word; one that can speak has by then
  }
  if (!window.open(new URL(`send.html#${new URLSearchParams({ service, id })}`, base()), '', 'popup,width=520,height=680')) {
    channel.close()
    return
  }
  return () => {
    if (state === 'handed') return end('unclear')
    state = 'ended'
    channel.close()
  }
}
