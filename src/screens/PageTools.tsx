import { useState } from 'react'
import { useStore } from 'zustand'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { AddPdf, type AddPdfProps } from '@/screens/AddPdf'
import { toolsOf, type ForPage } from '@/screens/toolsOf'

type PageToolsProps = ForPage & Pick<AddPdfProps, 'documentId' | 'ask' | 'onAsked'> & { className?: string }

/** The tools of the page in view, for the keyboard too. */
export function PageTools({ className, documentId, ask, onAsked, ...page }: PageToolsProps) {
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
      <AddPdf {...page} documentId={documentId} canEdit={mode === 'edit'} ask={ask} onAsked={onAsked} onDone={setSaid} />
      <p role="status" className="sr-only">
        {said}
      </p>
    </div>
  )
}
