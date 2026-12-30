import { readable } from '@/lib/outside'
import { isSame } from '@/lib/request/ask'
import type { Manifest } from '@/lib/request/layer'
import { messageFor, returnFor } from '@/lib/request/message'
import { offered } from '@/lib/send/window'

/** What making a link does, said before it is made too. */
export const GOES = "The PDF is locked before it leaves this device, and the server that carries it can't open it."

/** Who a request goes to once this many people have signed it, and what is said about that. With a `link` that goes to them, and without one the PDF. */
export function goesTo({ title, sender, people }: Manifest, done: number, code: string, again: boolean, link?: string) {
  const about = { title, sender: sender.name, code, app: new URL('.', window.location.href).href, link }
  const last = people.at(done - 1)
  if (done === people.length) {
    const mine = !!last && isSame(last, sender)
    return {
      to: sender,
      mine,
      heading: mine ? 'Everyone has signed' : `Now send it back to ${readable(sender.name)}`,
      says: mine ? 'Save the signed PDF, and give everyone a copy.' : `Everyone has signed. ${readable(sender.name)} is waiting for the signed PDF.`,
      name: `${title} - signed.pdf`,
      message: returnFor(about),
    }
  }
  const [next, ...rest] = people.slice(done)
  const mine = !done && isSame(next, sender) // by name alone where an email is missing, so sending stays possible
  const after = rest.length ? `After ${mine ? 'you' : readable(next.name)}, it goes on to ${new Intl.ListFormat('en').format(rest.map(({ name }) => readable(name)))}.` : ''
  return {
    to: next,
    mine,
    heading: mine ? 'You sign first' : again ? `Remind ${readable(next.name)}` : `Now send it to ${readable(next.name)}`,
    says: `${mine ? 'Save the PDF, then open it from Home and sign it.' : offered().length ? '' : "OpenInk can't send it for you, so you send it yourself."} ${after}`.trim(),
    name: `${title} - to sign.pdf`,
    message: messageFor({ ...about, to: next.name, again }),
  }
}
