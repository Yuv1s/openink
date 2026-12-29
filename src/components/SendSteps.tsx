import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Mail } from 'lucide-react'
import { PickerFooter } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { download } from '@/lib/download'
import { readable } from '@/lib/outside'
import { isSame } from '@/lib/request/ask'
import type { Manifest } from '@/lib/request/layer'
import { draftOf, isOneAddress, messageFor, returnFor, type Message } from '@/lib/request/message'
import { SERVICES, type Service } from '@/lib/send/mail'
import { offered, openSending, type Ended } from '@/lib/send/window'

const list = (names: string[]) => new Intl.ListFormat('en').format(names)
const appUrl = () => new URL('.', window.location.href).href

/** Who a request goes to once this many people have signed it, and what is said about that. */
function goesTo({ title, sender, people }: Manifest, done: number, code: string, again: boolean, sends: boolean) {
  const about = { title, sender: sender.name, code, app: appUrl() }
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
  const after = rest.length ? `After ${mine ? 'you' : readable(next.name)}, it goes on to ${list(rest.map(({ name }) => readable(name)))}.` : ''
  return {
    to: next,
    mine,
    heading: mine ? 'You sign first' : again ? `Remind ${readable(next.name)}` : `Now send it to ${readable(next.name)}`,
    says: `${mine ? 'Save the PDF, then open it from Home and sign it.' : sends ? '' : "OpenInk can't send it for you, so you send it yourself."} ${after}`.trim(),
    name: `${title} - to sign.pdf`,
    message: messageFor({ ...about, to: next.name, again }),
  }
}

interface SendStepsProps {
  pdf: Blob
  manifest: Manifest
  /** How many people have signed it. */
  done: number
  code: string
  /** It was sent to them before. */
  again?: boolean
  /** What there is to know about the file first. */
  children?: ReactNode
  /** The person has the file. */
  onHanded?: () => void
  /** It is going out from here, and how that ends may never be heard: keep now what must not be lost. */
  onLeaving?: () => void
  onClose: () => void
}

/** How a request gets to whoever is next, in a dialog. */
export function SendSteps({ pdf, manifest, done, code, again = false, children, onHanded, onLeaving, onClose }: SendStepsProps) {
  const { to, mine, heading, says, name, message } = goesTo(manifest, done, code, again, offered().length > 0)
  const title = useRef<HTMLHeadingElement>(null)
  const [said, setSaid] = useState('')
  useEffect(() => title.current?.focus(), [])

  const file = new File([pdf], name, { type: 'application/pdf' })
  const shares = !!navigator.canShare?.({ files: [file] })
  const phone = !mine && shares && window.matchMedia('(pointer: coarse)').matches // where sharing is how files are sent
  const here = isOneAddress(to.email) && offered().some((service) => pdf.size <= SERVICES[service].most) // OpenInk can send it
  const share = () => {
    setSaid('')
    navigator.share({ files: [file], title: message.subject, text: message.body }).then(onHanded, (error: unknown) => {
      // Closing the share sheet, or asking for a second one, is no failure.
      if (error instanceof DOMException && ['AbortError', 'InvalidStateError'].includes(error.name)) return
      setSaid("Sharing didn't work. Save the PDF and attach it to an email instead.")
    })
  }
  const save = () => {
    download(file, file.name)
    onHanded?.()
    setSaid(`“${readable(file.name)}” is in your downloads.`)
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle ref={title} tabIndex={-1} className="outline-none [overflow-wrap:anywhere]">
          {heading}
        </DialogTitle>
        <DialogDescription className="text-pretty [overflow-wrap:anywhere] empty:hidden">{says}</DialogDescription>
      </DialogHeader>
      {children}
      {phone && (
        <Button size="lg" onClick={share}>
          Share the PDF…
        </Button>
      )}
      {!mine && offered().length > 0 && <SendFromHere pdf={pdf} name={name} message={message} to={to} second={phone} onHanded={onHanded} onLeaving={onLeaving} />}
      {mine ? (
        <Button className="justify-self-start" onClick={save}>
          Save the PDF
        </Button>
      ) : (
        <div className="grid gap-2">
          {(phone || offered().length > 0) && <p className="text-muted-foreground">{phone || here ? 'Or send' : 'Send'} it by email yourself:</p>}
          <ol className="grid gap-3">
            <Step at={1} says="Save the PDF to this device.">
              <Button variant={phone || here ? 'outline' : 'default'} onClick={save}>
                Save the PDF
              </Button>
            </Step>
            <Step at={2} says="Open an email that's already written. Then attach the PDF you saved, because OpenInk can't attach it there for you.">
              <WriteEmail message={message} to={to} />
            </Step>
          </ol>
        </div>
      )}
      <div className="grid gap-1 rounded-lg bg-foreground/3 p-3 ring-1 ring-foreground/8">
        <p>
          Check code <strong className="font-medium whitespace-nowrap tabular-nums select-all">{code}</strong>
        </p>
        <p className="text-pretty text-muted-foreground">Whoever opens this PDF sees the same code. Compare it by phone to be sure that nobody swapped the file.{done > 0 && " It only covers the PDF as it was first sent, not signatures added later."}</p>
      </div>
      <p role="status" className="text-pretty [overflow-wrap:anywhere] empty:absolute">
        {said}
      </p>
      <PickerFooter>
        {shares && !phone && (
          <Button variant="outline" onClick={share}>
            Share…
          </Button>
        )}
        <CopyMessage message={message} onSaid={setSaid} />
        <Button variant="outline" onClick={onClose}>
          Done
        </Button>
      </PickerFooter>
    </>
  )
}

interface SendFromHereProps {
  pdf: Blob
  name: string
  message: Message
  to: { name: string; email: string }
  /** Another way to send it comes first. */
  second: boolean
  onHanded?: () => void
  /** It is going out from here, and how that ends may never be heard: keep now what must not be lost. */
  onLeaving?: () => void
}

/** Sends it from the person's own Gmail or Outlook, in a window of its own (D90). */
function SendFromHere({ pdf, name, message, to, second, onHanded, onLeaving }: SendFromHereProps) {
  const [said, setSaid] = useState('')
  const [waits, setWaits] = useState(false) // handed over, or sent
  const letGo = useRef<() => void>(undefined)
  useEffect(() => () => letGo.current?.(), [])

  if (!isOneAddress(to.email)) return <p className="text-pretty [overflow-wrap:anywhere]">This request has no email address for {readable(to.name)}, so OpenInk can't send it for you.</p>

  const services = offered()
  const fits = services.filter((service) => pdf.size <= SERVICES[service].most)
  const tooBig = services.filter((service) => !fits.includes(service)).map((service) => SERVICES[service].name)
  const send = (service: Service) => {
    const from = SERVICES[service].name
    letGo.current?.() // pressed again before it was handed over: the last window is the one that counts
    const ended = (how: Ended) => {
      letGo.current = undefined
      setWaits(how === 'sent')
      if (how === 'sent' || how === 'unclear') onHanded?.()
      setSaid(
        {
          sent: `Sent to ${to.email}. If it can't be delivered, you should get an email saying so.`,
          unclear: `It may have been sent. Look in the Sent folder of your ${from} before you try again.`,
          refused: `${from} refused it, so nothing was sent.`,
          stopped: 'Nothing was sent.',
          failed: `Nothing was sent. ${from} didn't give OpenInk permission to send, or the window took too long.`,
        }[how],
      )
    }
    const handed = () => {
      onLeaving?.()
      setWaits(true)
      setSaid(`Sending from ${from}. If its window closes without saying how it went, look in your Sent folder before you try again.`)
    }
    letGo.current = openSending(service, { to: to.email, ...message, name, pdf }, handed, ended)
    setSaid(letGo.current ? 'Choose your account in the window that opened. Nothing is sent before that.' : "The browser didn't open the window. Allow pop-ups for OpenInk, then try again.")
  }

  return (
    <div className="grid gap-2">
      {fits.length > 0 && (
        <>
          <div className="flex flex-wrap gap-2">
            {fits.map((service, at) => (
              <Button key={service} variant={at || second ? 'outline' : 'default'} disabled={waits} onClick={() => send(service)}>
                Send with {SERVICES[service].name}
              </Button>
            ))}
          </div>
          <p className="text-pretty text-muted-foreground [overflow-wrap:anywhere]">It goes to {to.email} from your own account, with the PDF attached. OpenInk can't read your email.</p>
        </>
      )}
      {tooBig.length > 0 && <p className="text-pretty">This PDF is too big to send with {list(tooBig)} from here.</p>}
      <p role="status" className="text-pretty [overflow-wrap:anywhere] empty:absolute">
        {said}
      </p>
    </div>
  )
}

/** Opens a draft in the person's own mail app. */
export function WriteEmail({ message, to }: { message: Message; to: { email: string } }) {
  return (
    <Button asChild variant="outline">
      <a href={draftOf(message, to)}>
        <Mail className="size-5" strokeWidth={1.5} aria-hidden />
        Write the email
      </a>
    </Button>
  )
}

export function CopyMessage({ message, onSaid }: { message: Message; onSaid: (says: string) => void }) {
  const copy = () =>
    void navigator.clipboard.writeText(message.body).then(
      () => onSaid('Message copied.'),
      () => onSaid("The browser didn't let OpenInk copy the message."),
    )
  return (
    <Button variant="outline" onClick={copy}>
      Copy message
    </Button>
  )
}

function Step({ at, says, children }: { at: number; says: string; children: ReactNode }) {
  return (
    <li className="grid grid-cols-[auto_1fr] items-start gap-x-3 gap-y-2">
      <span aria-hidden className="grid size-6 place-content-center rounded-full bg-foreground/8 text-xs font-medium tabular-nums">
        {at}
      </span>
      <p className="text-pretty">{says}</p>
      <div className="col-start-2">{children}</div>
    </li>
  )
}
