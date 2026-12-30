import { useRef, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'

interface OpeningProps {
  /** Why it can't be opened. */
  failure?: string
  onRetry?: () => void
  /** What else there is to do then. */
  children?: ReactNode
}

/** What is there while a document opens, and when it can't be. */
export function Opening({ failure, onRetry, children }: OpeningProps) {
  const main = useRef<HTMLElement>(null)
  return (
    <div className="flex h-dvh flex-col">
      <header className="h-14 shrink-0 border-b">
        <h1 className="sr-only">OpenInk</h1>
      </header>
      <main ref={main} tabIndex={-1} className="relative min-h-0 flex-1 overflow-hidden p-2 outline-none">
        <p role="status" className="sr-only">
          {!failure && 'Opening…'}
        </p>
        {failure ? (
          <div className="grid h-full place-content-center justify-items-center gap-5 p-6 text-center">
            <p role="alert" className="max-w-sm text-balance">
              {failure}
            </p>
            {onRetry && (
              <Button
                onClick={() => {
                  main.current?.focus() // the button goes away
                  onRetry()
                }}
              >
                Try again
              </Button>
            )}
            <Button asChild variant="outline">
              <a href="#/">Back to Home</a>
            </Button>
            {children}
          </div>
        ) : (
          <div className="mx-auto aspect-[1/1.414] w-full max-w-[794px] animate-pulse bg-foreground/5" />
        )}
      </main>
    </div>
  )
}
