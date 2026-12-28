import { useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { ArrowUp, Trash2, UserRoundPlus } from 'lucide-react'
import { Field } from '@/components/Field'
import { FormDialog, FormShell, type FormDialogProps, type InDialog } from '@/components/FormDialog'
import { Button } from '@/components/ui/button'
import type { Editor } from '@/lib/edit/editor'
import type { Asking } from '@/lib/edit/items'
import { inkFor, isSame } from '@/lib/request/ask'
import { MOST_NAME, MOST_PEOPLE } from '@/lib/request/manifest'
import { isOneAddress } from '@/lib/request/message'
import type { Profile } from '@/lib/store'

interface PeopleProps {
  editor: Editor
  /** Whoever asks, who can be one of them. */
  profile?: Profile
  /** Somebody is on the list now. */
  onDone: () => void
}

/** Who is asked to sign, in the order in which they do. */
export function PeopleDialog({ open, onClose, onClosed, ...rest }: PeopleProps & FormDialogProps) {
  return <FormDialog {...{ open, onClose, onClosed }}>{(inside) => <People {...rest} {...inside} />}</FormDialog>
}

function People({ editor, profile, onDone, ...inside }: PeopleProps & InDialog) {
  const list = useRef<HTMLOListElement>(null)
  const [before] = useState(() => editor.state.getState().people)
  const [people, setPeople] = useState<readonly Asking[]>(() => (before.length ? before : [{ id: 'p1', name: '', email: '', ink: inkFor([]) }]))
  // Never one that somebody had while this was open: their fields would go to the next person.
  const [last, setLast] = useState(() => Math.max(...people.map(({ id }) => Number(id.slice(1)))))
  const [wrong, setWrong] = useState<Record<string, { name?: string; email?: string }>>({})
  const me = { name: profile?.name ?? '', email: profile?.email ?? '' }

  const focusOn = (id: string | undefined) => list.current?.querySelector<HTMLElement>(`[data-person="${id}"] input`)?.focus()
  const show = (next: readonly Asking[], id?: string) => {
    flushSync(() => setPeople(next))
    focusOn(id)
  }
  const add = (me: { name: string; email: string } | undefined) => {
    const next = { id: `p${last + 1}`, ...(me ?? { name: '', email: '' }), ink: inkFor(people) }
    setLast(last + 1)
    show(me ? [next, ...people] : [...people, next], next.id)
  }
  const write = (id: string, change: Partial<Asking>) => {
    setPeople(people.map((person) => (person.id === id ? { ...person, ...change } : person)))
    setWrong({ ...wrong, [id]: {} })
  }

  const run = async () => {
    const all = people.map((person) => ({ ...person, name: person.name.trim(), email: person.email.trim() }))
    // A new row nobody wrote in is nobody. Somebody who was there may have fields, so they only go by Remove.
    const some = all.filter(({ id, name, email }) => name || email || before.some((person) => person.id === id))
    const kept = some.length ? some : all.slice(0, 1)
    const problems = Object.fromEntries(
      kept.map(({ id, name, email }) => [
        id,
        {
          ...(!name && { name: 'Enter their name.' }),
          ...(email && !isOneAddress(email) && { email: 'Enter an email like name@example.com.' }),
        },
      ]),
    )
    setWrong(problems)
    if (Object.values(problems).some((problem) => Object.keys(problem).length)) return undefined
    editor.ask(kept)
    return true
  }

  return (
    <FormShell
      title="Who needs to sign?"
      about="They sign one after another, in this order. Everyone who gets the PDF can see these names and emails."
      submit={['Next: place fields', 'Saving…']}
      run={run}
      onDone={onDone}
      {...inside}
    >
      <ol ref={list} aria-label="People" className="grid gap-3">
        {people.map((person, at) => {
          const called = person.name.trim() || person.role || `person ${at + 1}`
          return (
            <li key={person.id} data-person={person.id} className="grid gap-2 rounded-lg bg-foreground/3 p-3 ring-1 ring-foreground/8">
              <div className="flex items-center gap-2">
                <span
                  aria-hidden
                  className="grid size-6 place-content-center rounded-full text-xs font-medium text-white tabular-nums forced-color-adjust-none"
                  style={{ backgroundColor: person.ink }}
                >
                  {at + 1}
                </span>
                {person.role && <span className="min-w-0 truncate font-medium">{person.role}</span>}
                <span className={person.role ? 'shrink-0 text-muted-foreground' : 'font-medium'}>{at === 0 ? 'Signs first' : at === people.length - 1 ? 'Signs last' : `Signs ${at + 1}${at === 1 ? 'nd' : at === 2 ? 'rd' : 'th'}`}</span>
                <span className="ml-auto flex">
                  {at > 0 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`Move ${called} up`}
                      title="Move up"
                      onClick={() => show(people.toSpliced(at, 1).toSpliced(at - 1, 0, person), person.id)}
                    >
                      <ArrowUp className="size-5" strokeWidth={1.5} />
                    </Button>
                  )}
                  {people.length > 1 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove ${called}`}
                      title="Remove"
                      onClick={() => show(people.toSpliced(at, 1), (people[at + 1] ?? people[at - 1]).id)}
                    >
                      <Trash2 className="size-5" strokeWidth={1.5} />
                    </Button>
                  )}
                </span>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field
                  label="Name"
                  autoComplete="off"
                  aria-required
                  maxLength={MOST_NAME}
                  value={person.name}
                  problem={wrong[person.id]?.name}
                  onValue={(name) => write(person.id, { name })}
                />
                <Field
                  label="Email (optional)"
                  type="email"
                  autoComplete="off"
                  maxLength={MOST_NAME}
                  value={person.email}
                  problem={wrong[person.id]?.email}
                  onValue={(email) => write(person.id, { email })}
                />
              </div>
            </li>
          )
        })}
      </ol>
      {people.length < MOST_PEOPLE ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={() => add(undefined)}>
            <UserRoundPlus className="size-5" strokeWidth={1.5} aria-hidden />
            Add person
          </Button>
          {!people.some((person) => isSame(person, me)) && (
            <Button type="button" variant="outline" onClick={() => add(me)}>
              I sign too
            </Button>
          )}
        </div>
      ) : (
        <p className="text-pretty text-muted-foreground">{MOST_PEOPLE} people is the most one request can have.</p>
      )}
    </FormShell>
  )
}
