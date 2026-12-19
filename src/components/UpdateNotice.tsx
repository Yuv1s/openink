import { useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/button'
import { getUpdate, later, onUpdate, updateNow } from '@/updates'

/** Says a newer OpenInk is ready. Above the viewer's controls on a phone, and clear of them in the corner elsewhere. */
export function UpdateNotice() {
  const update = useSyncExternalStore(onUpdate, getUpdate)
  return (
    <div role="status" className="pointer-events-none fixed inset-x-3 bottom-18 z-40 sm:inset-x-auto sm:top-18 sm:right-4 sm:bottom-auto">
      {update !== 'none' && (
        <div className="pointer-events-auto flex min-h-13 max-w-md animate-in items-center gap-2 rounded-lg bg-popover py-2 pr-2 pl-4 text-sm text-popover-foreground shadow-[0_16px_48px_-16px_rgb(0_0_0/0.25)] ring-1 ring-foreground/8 duration-200 ease-out fade-in-0 slide-in-from-bottom-2 sm:slide-in-from-top-2">
          {update === 'updating' ? (
            <p className="pr-2 text-pretty">Updating… If this takes a while, close your other OpenInk tabs.</p>
          ) : (
            <>
              <p className="mr-auto pr-2 text-pretty">
                {update === 'unsaved'
                  ? "OpenInk can't update yet, because your last change isn't saved. This device may be out of space."
                  : 'A new version of OpenInk is ready.'}
              </p>
              <Button variant="ghost" onClick={later}>
                Later
              </Button>
              <Button onClick={updateNow}>Reload</Button>
            </>
          )}
        </div>
      )}
    </div>
  )
}
