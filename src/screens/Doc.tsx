import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { explain, requestIn, UncheckedError, type Asked } from '@/opening'
import { Sign } from '@/screens/Sign'
import { Viewer } from '@/screens/Viewer'

/** S2, or the signer's view of a document that asks people to sign. */
export function Doc({ id }: { id: string }) {
  const [found, setFound] = useState<Asked | 'none' | 'changed' | 'unchecked'>()
  const [failure, setFailure] = useState<{ says: string; opens: boolean }>()
  const [times, setTimes] = useState(0)
  useEffect(() => {
    let live = true
    requestIn(id).then(
      (asked) => live && setFound(asked ?? 'none'),
      (error: unknown) => {
        if (!live) return
        setFound(undefined) // after a turn, what was there before it
        const unchecked = error instanceof UncheckedError
        setFailure({
          says: !unchecked
            ? explain(error)
            : error.signedHere
              ? "OpenInk couldn't check the signed copy of this PDF. Go back to Home to open it again, or to download that copy."
              : "This PDF asks people to sign, and OpenInk couldn't check it just now. Go back to Home and open it again.",
          opens: unchecked && !error.signedHere,
        })
      },
    )
    return () => void (live = false)
  }, [id, times])

  if (typeof found === 'string') return <Viewer id={id} wasRequest={found === 'none' ? undefined : found} />
  if (found) return <Sign key={found.turns.length} request={found} onSigned={() => setTimes(times + 1)} />
  return (
    <div className="flex h-dvh flex-col">
      <div className="h-14 shrink-0 border-b" />
      <main className="relative min-h-0 flex-1 overflow-hidden p-2">
        <p role="status" className="sr-only">
          {!failure && 'Opening…'}
        </p>
        {failure ? (
          <div className="grid h-full place-content-center justify-items-center gap-5 p-6 text-center">
            <p role="alert" className="max-w-sm text-balance">
              {failure.says}
            </p>
            <Button asChild variant="outline">
              <a href="#/">Back to Home</a>
            </Button>
            {/* An odd file can fail every time, and can still be read. */}
            {failure.opens && (
              <Button variant="ghost" onClick={() => setFound('unchecked')}>
                Open it as a PDF
              </Button>
            )}
          </div>
        ) : (
          <div className="mx-auto aspect-[1/1.414] w-full max-w-[794px] animate-pulse bg-foreground/5" />
        )}
      </main>
    </div>
  )
}
