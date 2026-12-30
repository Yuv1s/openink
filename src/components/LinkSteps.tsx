import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { GOES, goesTo } from '@/components/goesTo'
import { CheckCode, SendFromHere, SendSteps, WriteEmail, type SendStepsProps } from '@/components/SendSteps'
import { PickerFooter } from '@/components/SignatureDialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { hasLinks } from '@/lib/link/courier'
import { readable } from '@/lib/outside'
import { isOneAddress } from '@/lib/request/message'
import { offered } from '@/lib/send/window'
import { listLinks, markStopping, StoreError, type OpenLink } from '@/lib/store'
import { bringUp, inUse, lastDayOf, makeLink, stopLinks, urlOf, type Refused } from '@/links'
import { explain } from '@/opening'

const NOT_MADE: Record<Refused | 'stopped', string> = {
  large: 'This PDF is over 25 MB, which is too big for a link.',
  full: 'The server that carries the links is full right now.',
  limit: "Your network has reached today's limit for links. You can make one again tomorrow.",
  away: "OpenInk couldn't reach the server that carries the links.",
  stopped: 'The link was stopped in another tab.',
}

const NOT_ADDED: Record<Refused | 'other', string> = {
  large: "The last signature doesn't fit in the link.",
  full: "The server that carries the links is full, so the last signature isn't in the link.",
  limit: "Your network has reached today's limit for links, so the last signature isn't in the link yet.",
  away: "OpenInk couldn't reach the server that carries the links, so the last signature isn't in the link yet.",
  other: 'Somebody signed another copy of this PDF through the link. Ask the people who signed which copy counts.',
}

const BUSY = { make: 'Making the link…', look: 'One moment…', stop: 'Stopping the link…' }

type State =
  | { is: 'busy'; says: string }
  /** There is no link to send, and what there is to say about that. One that isn't good enough can still be stopped. */
  | { is: 'none'; says: string; link?: OpenLink; button?: ['Make the link' | 'Make a new link' | 'Try again', 'make' | 'look'] | ['Stop anyway', 'stop'] }
  | { is: 'link'; link: OpenLink }
  | { is: 'pdf' }

interface LinkStepsProps extends SendStepsProps {
  /** Keeps the request on this device, and then a link is made at once. Without it, the request is here already. */
  keep?: () => Promise<void>
  /** Somebody else's turn came in through the link, so what is shown here is behind. */
  onTaken?: () => void
}

/** SendSteps, but with a link that opens the PDF: the one in use, or a new one. Sending the PDF itself is always the other way. */
export function LinkSteps({ keep, onTaken, ...rest }: LinkStepsProps) {
  const { pdf, manifest, done, code, again = false, children, onHanded, onLeaving, onClose } = rest
  const [state, setState] = useState<State>(hasLinks && !goesTo(manifest, done, code, again).mine ? { is: 'busy', says: BUSY[keep ? 'make' : 'look'] } : { is: 'pdf' })
  const [said, setSaid] = useState('')
  const title = useRef<HTMLHeadingElement>(null)
  const making = useRef<AbortController>(undefined)
  const isBehind = useRef(false) // somebody's turn came in, so this still has something to say, and nothing to send
  const link = 'link' in state ? state.link : undefined
  const { to, heading, says, message } = goesTo(manifest, done, code, again, link && urlOf(link))

  const look = async (): Promise<State> => {
    const used = () => listLinks(manifest.id).then(inUse)
    let link = await used()
    let how: Awaited<ReturnType<typeof bringUp>> = 'same'
    let trouble: string | undefined
    if (typeof link === 'object' && link.state === 'live' && link.sent < done) {
      how = await bringUp(link).catch((error: unknown) => {
        trouble = error instanceof StoreError ? explain(error) : "OpenInk couldn't check everything in the link, so the last signature isn't in it yet."
        return 'away'
      })
      if (how === 'taken') onTaken?.()
      link = await used()
    }
    if (typeof link === 'object' && link.state === 'live') {
      if (link.sent >= done) return { is: 'link', link }
      const why = how === 'same' || how === 'taken' || how === 'over' ? 'away' : how
      return { is: 'none', says: trouble ?? NOT_ADDED[why], link, button: why === 'away' ? ['Try again', 'look'] : undefined }
    }
    if (done === manifest.people.length) return { is: 'pdf' }
    if (link === 'ended') return { is: 'none', says: 'The link has ended.', button: ['Make a new link', 'make'] }
    if (link) {
      const says = "The link stopped working, because something in it isn't a signature that OpenInk can accept. The last good version is on this device."
      return { is: 'none', says, link, button: ['Make a new link', 'make'] }
    }
    return { is: 'none', says: `With a link, ${readable(to.name)} opens this PDF in the browser and signs it there. Nobody has to save or attach a file. ${GOES}`, button: ['Make the link', 'make'] }
  }
  const make = async (): Promise<State | undefined> => {
    const { signal } = (making.current = new AbortController())
    await keep?.()
    const why = await makeLink(manifest.id, new Uint8Array(await pdf.arrayBuffer()), done, signal)
    if (signal.aborted) return undefined
    return why ? { is: 'none', says: NOT_MADE[why], button: why === 'away' || why === 'stopped' ? ['Try again', 'make'] : undefined } : look()
  }
  const stop = async (link: OpenLink, anyway = false): Promise<State> => {
    // Somebody may have signed since the last look, and nobody can get that once the link is stopped.
    if (link.state === 'live' && !anyway) {
      const check = () => bringUp(link).catch(() => 'away' as const)
      let how = await check()
      isBehind.current ||= how === 'taken'
      while (how === 'taken') how = await check() // there may be more that couldn't be taken
      if (how === 'away' || how === 'other') {
        const says = how === 'away' ? "OpenInk couldn't check for new signatures, so the link isn't stopped yet." : NOT_ADDED.other
        return { is: 'none', says: `${says} If you stop it anyway, any signature that is only in the link is lost.`, link, button: ['Stop anyway', 'stop'] }
      }
    }
    if (isBehind.current) onClose()
    await markStopping(manifest.id)
    const isLeft = (await stopLinks()).some(({ address }) => address === link.address)
    const says = isLeft ? `OpenInk couldn't reach the server, so the link may work until ${lastDayOf(link)}. It tries again whenever OpenInk opens.` : 'The link is stopped.'
    return { is: 'none', says, button: ['Make a new link', 'make'] }
  }
  /** Shows what comes of it, or when it failed, a way to do this instead. */
  const settle = (coming: Promise<State | undefined>, again: 'make' | 'look') =>
    void coming
      .catch((error: unknown): State => ({ is: 'none', says: explain(error), button: ['Try again', again] }))
      .then((next) => next && setState((now) => (now.is === 'busy' ? next : now))) // they may have chosen the PDF meanwhile
  const run = (what: keyof typeof BUSY, anyway = false) => {
    setSaid('')
    setState({ is: 'busy', says: BUSY[what] })
    settle(what === 'make' ? make() : what === 'stop' && link ? stop(link, anyway) : look(), what === 'make' ? what : 'look')
  }

  const start = useEffectEvent(() => {
    if (state.is === 'busy') settle(keep ? make() : look(), keep ? 'make' : 'look')
  })
  const leave = useEffectEvent(() => {
    making.current?.abort() // a link that isn't made yet is called off
    if (isBehind.current) onTaken?.()
  })
  useEffect(() => {
    start()
    return () => leave()
  }, [])
  useEffect(() => title.current?.focus(), [state]) // what had the focus may be gone

  if (state.is === 'pdf') return <SendSteps {...rest} />

  const phone = 'share' in navigator && window.matchMedia('(pointer: coarse)').matches
  const here = isOneAddress(to.email) && offered().length > 0 // OpenInk can send it
  const share = () => {
    setSaid('')
    navigator.share({ title: message.subject, text: message.body }).then(onHanded, (error: unknown) => {
      // Closing the share sheet, or asking for a second one, is no failure.
      if (error instanceof DOMException && ['AbortError', 'InvalidStateError'].includes(error.name)) return
      setSaid("Sharing didn't work. Copy the link and send it another way.")
    })
  }
  const copy = (link: OpenLink) =>
    void navigator.clipboard.writeText(urlOf(link)).then(
      () => {
        onHanded?.()
        setSaid('Link copied.')
      },
      () => setSaid("The browser didn't let OpenInk copy the link."),
    )
  const button = state.is === 'none' ? state.button : undefined

  return (
    <>
      <DialogHeader>
        <DialogTitle ref={title} tabIndex={-1} className="outline-none [overflow-wrap:anywhere]">
          {heading}
        </DialogTitle>
        <DialogDescription className="text-pretty [overflow-wrap:anywhere] empty:hidden">{says}</DialogDescription>
      </DialogHeader>
      {children}
      {state.is === 'link' && (
        <>
          {phone && (
            <Button size="lg" onClick={share}>
              Share the link…
            </Button>
          )}
          {offered().length > 0 && <SendFromHere message={message} to={to} second={phone} onHanded={onHanded} onLeaving={onLeaving} />}
          <div className="flex flex-wrap gap-2">
            <Button variant={phone || here ? 'outline' : 'default'} onClick={() => copy(state.link)}>
              Copy the link
            </Button>
            <WriteEmail message={message} to={to} onWrite={onHanded} />
          </div>
          <CheckCode code={code} done={done} what="the link" />
          <p className="text-pretty [overflow-wrap:anywhere]">
            The link works until {lastDayOf(state.link)}. {GOES} Whoever has the link can read it
            {done < manifest.people.length && ` and sign as ${readable(to.name)}`}, so send it only to {readable(to.name)}.
          </p>
        </>
      )}
      <p role="status" className="text-pretty [overflow-wrap:anywhere] empty:absolute">
        {state.is === 'link' ? said : state.says}
      </p>
      <PickerFooter>
        {link?.owner && button?.[1] !== 'stop' && (
          <AlertDialog>
            <AlertDialogTrigger data-slot="button" asChild>
              <Button variant="outline">Stop the link</Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Stop the link?</AlertDialogTitle>
                <AlertDialogDescription>
                  Nobody can open or sign the PDF with it after that. If OpenInk can't reach the server now, the link may work until {lastDayOf(link)}.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction variant="destructive" onClick={() => run('stop')}>
                  Stop the link
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
        {/* A sender on another device than the one that made the link, which can't stop it. */}
        {state.is === 'link' && !state.link.owner && !done && (
          <Button variant="outline" onClick={() => run('make')}>
            Make a new link
          </Button>
        )}
        <Button
          variant="outline"
          onClick={() => {
            if (isBehind.current) return onClose()
            making.current?.abort()
            setState({ is: 'pdf' })
          }}
        >
          Send the PDF instead
        </Button>
        {button && (
          <Button variant={button[1] === 'stop' ? 'destructive' : 'default'} onClick={() => run(button[1], true)}>
            {button[0]}
          </Button>
        )}
        <Button variant="outline" onClick={onClose}>
          {state.is === 'link' ? 'Done' : 'Close'}
        </Button>
      </PickerFooter>
    </>
  )
}
