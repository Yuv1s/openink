import './index.css'
import { sendIt, SERVICES, type Service } from './lib/send/mail'
import { ask, leaveFrom, signInUrl, type Asked } from './lib/send/signIn'
import { CHANNEL, CLIENTS, type Ended, type FromApp, type FromPage } from './lib/send/window'

// The one page that can reach Google and Microsoft (D90). It opens no PDFs: it carries one as bytes.

const KEPT = 'openink-send'
const WAIT = 10_000 // for the app's window, which a phone may have put to sleep
const page = crypto.randomUUID()
const back = new URL('send.html', window.location.href).href

function say(title: string, text: string) {
  document.title = `${title} · OpenInk`
  document.querySelector('h1')!.textContent = title
  document.querySelector('p')!.textContent = text
}
const again = 'Nothing was sent. Close this window and try again from OpenInk.'

/** What the app's window answers, if it is waiting for this one. Only the first page that is ready gets the message. */
function tell(channel: BroadcastChannel, id: string, says: 'opened' | 'ready') {
  return new Promise<FromApp | undefined>((resolve) => {
    const late = setTimeout(resolve, WAIT, undefined)
    channel.onmessage = ({ data }: MessageEvent<FromPage | FromApp>) => {
      if (data.id !== id || data.page !== page || 'says' in data) return
      clearTimeout(late)
      resolve(data)
    }
    channel.postMessage({ id, page, says } satisfies FromPage)
  })
}
const nothing = () => say('Nothing to send', 'Close this window and choose Send in OpenInk.')

async function start(service: Service, id: string) {
  if (!(await tell(new BroadcastChannel(CHANNEL), id, 'opened'))) return nothing() // another site's link must not ask anyone to sign in
  const asked = ask(service, id)
  sessionStorage.setItem(KEPT, JSON.stringify(asked))
  window.location.replace(await signInUrl(asked, CLIENTS, back))
}

async function finish(answer: string, asked: Asked) {
  const { name } = SERVICES[asked.service]
  const channel = new BroadcastChannel(CHANNEL)
  const end = (how: Ended, title: string, text: string) => {
    channel.postMessage({ id: asked.id, page, says: 'ended', how } satisfies FromPage)
    say(title, text)
  }
  const leave = await leaveFrom(answer, asked, CLIENTS, back)
  if (leave === 'stopped') return end('stopped', 'Not sent', `You didn't let OpenInk send from ${name}. ${again}`)
  if (leave === 'failed') return end('failed', 'Not sent', `${name} didn't let OpenInk send this. ${again}`)
  const mail = (await tell(channel, asked.id, 'ready'))?.mail
  if (!mail) return end('failed', 'Not sent', `OpenInk isn't waiting to send this any more. ${again}`)
  say('Sending…', `To ${mail.to}, from ${name}. Keep this window open.`)
  const closed = () => channel.postMessage({ id: asked.id, page, says: 'ended', how: 'unclear' } satisfies FromPage)
  window.addEventListener('pagehide', closed)
  const how = await sendIt(asked.service, leave.token, mail).catch(() => 'failed' as const) // it only throws before anything goes out
  window.removeEventListener('pagehide', closed)
  if (how === 'sent') end(how, 'Sent', `${name} accepted your message for ${mail.to}. If it can't be delivered, you should get an email saying so. You can close this window.`)
  else if (how === 'failed') end(how, 'Not sent', `OpenInk couldn't prepare the message. ${again}`)
  else if (how === 'refused') end(how, 'Not sent', `${name} refused the message. ${again}`)
  else end(how, 'It may have been sent', `The connection to ${name} broke or took too long. Look in your Sent folder before you try again.`)
}

// Not in a frame, as the app (D13). The sign-in page gets no hold on the app's window.
if (window.top === window.self) {
  window.opener = null
  const answer = window.location.hash
  history.replaceState(null, '', back) // the token is in it
  const kept = sessionStorage.getItem(KEPT)
  sessionStorage.removeItem(KEPT) // so loading this page again sends nothing
  const said = new URLSearchParams(answer.slice(1))
  const [service, id] = [said.get('service'), said.get('id')]
  if (id && (service === 'gmail' || service === 'outlook') && CLIENTS[service]) void start(service, id)
  else if (kept && said.has('state')) void finish(answer, JSON.parse(kept) as Asked)
  else nothing()
}
