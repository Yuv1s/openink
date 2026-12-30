import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { GOES, goesTo } from '@/components/goesTo'
import { CheckCode, SavePdf, SendFromHere, SendSteps, WriteEmail, type SendStepsProps } from '@/components/SendSteps'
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
import { goesBack } from '@/lib/request/ask'
import { bothNamed, isOneAddress } from '@/lib/request/message'
import { offered } from '@/lib/send/window'
import { listLinks, markStopping, noteLink, StoreError, type OpenLink } from '@/lib/store'
import { bringUp, inUse, lastDayOf, lookAt, makeLink, stopLinks, urlOf, whenInFront, type Brought, type Refused } from '@/links'
import { explain, isLooseInLink, noSpace } from '@/opening'

const NOT_MADE: Record<Refused | 'stopped' | 'date', string> = {
  large: 'This PDF is over 25 MB, which is too big for a link.',
  full: 'The server that carries the links is full right now.',
  limit: "Your network has reached today's limit for links. You can make one again tomorrow.",
  away: "OpenInk couldn't reach the server that carries the links.",
  stopped: 'The link was stopped in another tab.',
  date: "The link couldn't be made. Check that the date on this device is right.",
}

const NOT_ADDED: Record<Refused, string> = {
  large: "The last signature doesn't fit in the link.",
  full: "The server that carries the links is full, so the last signature isn't in the link yet.",
  limit: "Your network has reached today's limit for links, so the last signature isn't in the link yet.",
  away: "OpenInk couldn't reach the server that carries the links, so it can't tell if the last signature is in the link.",
}
const PARTED = 'Somebody signed another copy of this PDF through the link. Ask the people who signed which copy counts.'

// The same for a signature that goes back to the sender by itself: why it isn't there yet, and why it can't get there.
const NOT_YET = { limit: "Your network has reached today's limit for links.", full: NOT_MADE.full, away: NOT_MADE.away }
const NEVER = { large: "it doesn't fit", over: 'the link has ended or stopped working' }

const BUSY = { make: 'Making the link…', look: 'One moment…', add: 'One moment…', stop: 'Stopping the link…' }

/** `goes`: the last signature goes back through the link, which the sender may have made. */
type State = { goes?: boolean } & (
  | { is: 'busy'; says: string }
  /** There is no link to send, and what there is to say about that. One that isn't good enough can still be stopped. */
  | { is: 'none'; says: string; isUnsure?: boolean; link?: OpenLink; button?: ['Make the link' | 'Make a new link' | 'Try again', 'make' | 'look'] | ['Add it to the link', 'add'] | ['Stop anyway', 'stop'] }
  | { is: 'link'; link: OpenLink }
  /** Everyone has signed, and it is in the link. */
  | { is: 'back' }
  | { is: 'pdf' }
)

interface LinkStepsProps extends SendStepsProps {
  /** Keeps the request on this device, and then a link is made at once. Without it, the request is here already. */
  keep?: () => Promise<void>
  /** The document, if there was no room for this file of it. It still goes into a link that there is, but no new one is made for it. */
  loose?: string
  /** The address of the link that the person just signed to send it back through. */
  back?: string
  /** Everyone has signed, and it went back through the link. */
  onBack?: () => void
  /** Somebody else's turn came in through the link, so what is shown here is behind. */
  onTaken?: () => void
}

/** SendSteps, but with a link that opens the PDF: the one in use, or a new one. Sending the PDF itself is always the other way. */
export function LinkSteps({ keep, loose, back, onBack, onTaken, ...rest }: LinkStepsProps) {
  const { pdf, manifest, done, code, again = false, children, onHanded, onLeaving, onClose } = rest
  const [state, setState] = useState<State>(hasLinks && !goesTo(manifest, done, code, again).mine ? { is: 'busy', says: BUSY[keep ? 'make' : 'look'], goes: !!back } : { is: 'pdf' })
  const [said, setSaid] = useState('')
  const title = useRef<HTMLHeadingElement>(null)
  const making = useRef<AbortController>(undefined)
  const isBehind = useRef(false) // somebody's turn came in, so this still has something to say, and nothing to send
  const link = 'link' in state ? state.link : undefined
  const { to, name, message, ...on } = goesTo(manifest, done, code, again, link && urlOf(link))
  const sender = readable(manifest.sender.name)

  /** `agreed` is the address of the link that the person agreed to have it in, and no other will do then. */
  const look = async (bring = bringUp, agreed = back): Promise<State> => {
    const used = () => listLinks(manifest.id).then((links) => inUse(agreed ? links.filter(({ address }) => address === agreed) : links))
    let link = await used()
    const goes = !!back || (typeof link === 'object' && goesBack(link, manifest, done))
    let how: Brought = 'same'
    let trouble: string | undefined
    let asked: string | undefined
    if (typeof link === 'object' && link.state === 'live' && (loose || link.sent < done)) {
      if (!link.owner && !agreed && (link.due ?? 0) < done) {
        const says = `You opened this PDF from a link that somebody else made, and the last signature isn't in it. If you add it, everyone who has that link gets it too.`
        return { is: 'none', says, link, button: ['Add it to the link', 'add'] }
      }
      asked = link.address
      if (!link.owner) await noteLink(asked, { due: done }).catch(() => {}) // so it is tried again later. Without room for that, only from here
      how = await bring({ ...link, due: done }).catch((error: unknown) => {
        if (noSpace(error)) return 'same' // for what others signed after this, so the server has this
        const isStore = error instanceof StoreError && error.reason !== 'changed' // that one only means that another tab was faster
        trouble = isStore ? explain(error) : `OpenInk couldn't check everything in the link${goes ? '' : ", so it can't tell if the last signature is in it"}.`
        return 'away'
      })
      if (how === 'taken') onTaken?.()
      link = await used()
    }
    const live = typeof link === 'object' && link.state === 'live' ? link : undefined
    // What is noted is about the file that is kept. And there may have been no room to note it. An answer from before this was signed doesn't count.
    if (live && (loose ? live.address === asked && isLooseInLink(loose, live.address) : live.sent >= done || (how === 'same' && live.address === asked && bring === bringUp))) {
      if (!goes || done < manifest.people.length) return { is: 'link', link: live, goes }
      onBack?.()
      return { is: 'back', goes }
    }
    const why = !live ? 'over' : how === 'same' || how === 'taken' ? 'away' : how
    if (goes) {
      const mine = !loose ? 'Your signature is kept on this device, but' : 'Your signature is only in this window, and'
      const not = why === 'away' ? "OpenInk can't tell if it was sent back" : 'not sent back yet' // an answer can get lost
      if (why === 'away' || why === 'limit' || why === 'full') return { is: 'none', isUnsure: why === 'away', says: `${mine} ${not}. ${trouble ?? NOT_YET[why]}${loose ? '' : ' OpenInk tries again each time it opens.'}`, button: ['Try again', 'look'], goes }
      const because = typeof why === 'object' ? `somebody else signed first.${bothNamed(why)} Ask ${sender} which one counts` : NEVER[why]
      return { is: 'none', says: `${mine} can't go back through the link, because ${because}.`, goes }
    }
    if (live) {
      if (typeof why === 'object') return { is: 'none', says: `${PARTED}${bothNamed(why)}`, link: live }
      const isLost = why === 'away' || why === 'over'
      return { is: 'none', says: trouble ?? NOT_ADDED[isLost ? 'away' : why], link: live, button: isLost || why === 'full' ? ['Try again', 'look'] : undefined }
    }
    if (loose || done === manifest.people.length) return { is: 'pdf' }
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
    return why ? { is: 'none', says: NOT_MADE[why], button: why === 'away' || why === 'stopped' || why === 'date' ? ['Try again', 'make'] : undefined } : look()
  }
  const stop = async (link: OpenLink, anyway = false): Promise<State> => {
    // Somebody may have signed since the last look, and nobody can get that once the link is stopped.
    if (link.state === 'live' && !anyway) {
      const check = () => bringUp(link).catch(() => 'away' as const)
      let how = await check()
      isBehind.current ||= how === 'taken'
      while (how === 'taken') how = await check() // there may be more that couldn't be taken
      if (how === 'away' || typeof how === 'object') {
        const says = how === 'away' ? "OpenInk couldn't check for new signatures, so the link isn't stopped yet." : `${PARTED}${bothNamed(how)}`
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
      .catch((error: unknown): State => ({ is: 'none', says: explain(error), button: ['Try again', again], goes: state.goes }))
      .then((next) => next && setState((now) => (now.is === 'busy' ? next : now))) // they may have chosen the PDF meanwhile
  const run = (what: keyof typeof BUSY, anyway = false) => {
    setSaid('')
    setState({ is: 'busy', says: BUSY[what], goes: state.goes })
    settle(what === 'make' ? make() : what === 'stop' && link ? stop(link, anyway) : what === 'add' && link ? look(bringUp, link.address) : look(), what === 'make' ? what : 'look')
  }

  const start = useEffectEvent(() => {
    if (state.is === 'busy') settle(keep ? make() : look(), keep ? 'make' : 'look')
    else if (done)
      void listLinks(manifest.id)
        .then(inUse)
        .then((link) => (typeof link === 'object' && link.owner ? look() : undefined)) // the sender signed last, and whoever they gave their link gets that too
        .catch(() => {})
  })
  // OpenInk tries again whenever its window comes to the front, and then this isn't true any more.
  const lookAgain = useEffectEvent(() => {
    if (state.is !== 'none' || state.button?.[1] !== 'look') return
    look(lookAt).then(
      (next) => next.is !== 'none' && setState((now) => (now === state ? next : now)),
      () => {},
    )
  })
  const leave = useEffectEvent(() => {
    making.current?.abort() // a link that isn't made yet is called off
    if (isBehind.current) onTaken?.()
  })
  useEffect(() => {
    start()
    return () => leave()
  }, [])
  useEffect(() => whenInFront(() => lookAgain()), [])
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
  const [heading, says] = !state.goes
    ? [on.heading, on.says]
    : state.is === 'link'
      ? [on.heading, `Your signature went back through the link. ${on.says}`]
      : state.is === 'back'
        ? ['Sent back through the link', `Everyone has signed. If the link came from ${sender}, they get it the next time they open OpenInk.`]
        : [state.is === 'busy' ? 'Sending it back…' : button ? (state.is === 'none' && state.isUnsure ? 'Not confirmed yet' : 'Not sent back yet') : 'Not sent back', '']

  return (
    <>
      <DialogHeader>
        <DialogTitle ref={title} tabIndex={-1} className="outline-none [overflow-wrap:anywhere]">
          {heading}
        </DialogTitle>
        <DialogDescription className="text-pretty [overflow-wrap:anywhere] empty:hidden">{says}</DialogDescription>
      </DialogHeader>
      {children}
      {(state.is === 'back' || loose) && (
        <SavePdf pdf={pdf} name={name} variant={loose ? 'default' : 'outline'} className="justify-self-start" onHanded={onHanded} onSaid={setSaid}>
          {loose ? 'Save the PDF' : 'Save a copy'}
        </SavePdf>
      )}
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
            {done < manifest.people.length && state.link.first < done && ` Whoever got it earlier can still open it, and could sign in ${readable(to.name)}'s place.`}
          </p>
        </>
      )}
      <p role="status" className="text-pretty [overflow-wrap:anywhere] empty:absolute">
        {['says' in state && state.says, said].filter(Boolean).join(' ')}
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
        {state.is !== 'back' && (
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
        )}
        {button && (
          <Button variant={button[1] === 'stop' ? 'destructive' : 'default'} onClick={() => run(button[1], true)}>
            {button[0]}
          </Button>
        )}
        <Button variant={state.is === 'back' && !loose ? 'default' : 'outline'} onClick={onClose}>
          {state.is === 'link' || state.is === 'back' ? 'Done' : 'Close'}
        </Button>
      </PickerFooter>
    </>
  )
}
