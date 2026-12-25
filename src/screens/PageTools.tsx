import { useState } from 'react'
import { useStore } from 'zustand'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { toolsOf, type ForPage } from '@/screens/toolsOf'

/** The tools of the page in view, for the keyboard too. */
export function PageTools({ className, ...page }: ForPage & { className?: string }) {
  const mode = useStore(page.editor.state, (state) => state.mode)
  const [said, setSaid] = useState('')
  if (mode !== 'edit' && mode !== 'arranging') return null
  return (
    <div role="group" aria-label="Page" className={cn('flex items-center', className)}>
      {Object.entries(toolsOf(page)).map(([name, { icon: Icon, label, done, run }]) => (
        <Button
          key={name}
          variant="ghost"
          size="icon"
          aria-label={label}
          title={label}
          aria-disabled={!run || mode !== 'edit'} // not disabled, which would lose the focus each time
          onClick={async () => {
            if (!run || mode !== 'edit') return
            setSaid('')
            if (await run()) setSaid(done)
          }}
        >
          <Icon className="size-5" strokeWidth={1.5} aria-hidden />
        </Button>
      ))}
      <p role="status" className="sr-only">
        {said}
      </p>
    </div>
  )
}
