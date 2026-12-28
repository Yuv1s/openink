import { useId } from 'react'
import { UsersRound } from 'lucide-react'
import { useStore } from 'zustand'
import { Button } from '@/components/ui/button'
import type { Editor } from '@/lib/edit/editor'

interface AskBarProps {
  editor: Editor
  /** Who the next field is for. */
  who?: string
  onWho: (id: string) => void
  onPeople: () => void
  onDone: () => void
}

/** Whose fields are being placed, over the document. */
export function AskBar({ editor, who, onWho, onPeople, onDone }: AskBarProps) {
  const { people, mode } = useStore(editor.state)
  const id = useId()
  const person = people.find((one) => one.id === who) ?? people.at(0)
  return (
    <div className="pointer-events-auto flex max-w-full animate-in items-center gap-1 rounded-lg bg-popover py-1.5 pr-1.5 pl-4 text-sm text-popover-foreground shadow-[0_16px_48px_-16px_rgb(0_0_0/0.25)] ring-1 ring-foreground/8 duration-200 ease-out fade-in-0 slide-in-from-top-2">
      {person ? (
        <>
          <label htmlFor={id} className="whitespace-nowrap">
            Fields for
          </label>
          <span aria-hidden className="ml-1 size-3 shrink-0 rounded-full forced-color-adjust-none" style={{ backgroundColor: person.ink }} />
          <select
            id={id}
            value={person.id}
            onChange={(event) => onWho(event.target.value)}
            className="h-9 max-w-56 min-w-0 rounded-md text-ellipsis bg-transparent px-1 text-base font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:h-11 md:text-sm"
          >
            {people.map(({ id, name, role }) => (
              <option key={id} value={id}>
                {name || role}
              </option>
            ))}
          </select>
        </>
      ) : (
        <p>Nobody is asked to sign yet.</p>
      )}
      <Button variant="ghost" disabled={mode !== 'edit'} aria-label="People" title="People" onClick={onPeople}>
        <UsersRound className="size-5" strokeWidth={1.5} aria-hidden />
        <span className="max-sm:hidden">People</span>
      </Button>
      <Button variant="ghost" onClick={onDone}>
        Done
      </Button>
    </div>
  )
}
