import { useEffect, useState } from 'react'
import { readCode } from '@/lib/link/code'
import { hasLinks } from '@/lib/link/courier'
import { openLink } from '@/links'
import { explain, letGo, OpenError } from '@/opening'
import { Opening } from '@/screens/Opening'

const FAILED = {
  bad: 'This link has no PDF that OpenInk can sign. Ask the sender for a new one.',
  gone: 'This link has ended or was stopped. Ask the sender for a new one.',
  away: "OpenInk couldn't reach the server that carries the links. Check your connection, then try again.",
}

/** What a link for signing opens (Phase 8). It gives way to the document, once that is on this device. */
export function Link({ code }: { code: string }) {
  const [failure, setFailure] = useState<{ says: string; canRetry?: boolean } | undefined>(
    !hasLinks
      ? { says: "This copy of OpenInk can't open links. Ask the sender for the PDF instead." }
      : readCode(code)
        ? undefined
        : { says: "This link isn't complete. Copy all of it from the message you got, or ask the sender to send it again." },
  )
  const isOpening = !failure
  useEffect(() => {
    if (!isOpening) return
    let live = true
    openLink(code).then(
      (opened) => {
        if (typeof opened === 'string') return live && setFailure({ says: FAILED[opened], canRetry: opened === 'away' })
        // In place of the link, so that Back doesn't open it again. Until then, loading the page again does.
        if (live) window.location.replace(`#/doc/${opened.id}`)
        else letGo(opened.id)
      },
      (error: unknown) => live && setFailure({ says: explain(error), canRetry: !(error instanceof OpenError) }),
    )
    return () => void (live = false)
  }, [code, isOpening])
  return <Opening failure={failure?.says} onRetry={failure?.canRetry ? () => setFailure(undefined) : undefined} />
}
