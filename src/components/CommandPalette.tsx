import { useEffect, useEffectEvent, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Archive, CircleHelp, Home, Search, Settings, ShieldCheck } from 'lucide-react'
import { commandsHere, type Command } from '@/commands'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'

const SCREENS = [
  { name: 'Home', icon: Home, hash: '#/' },
  { name: 'Verify a PDF', icon: ShieldCheck, hash: '#/verify' },
  { name: 'Settings', icon: Settings, hash: '#/settings' },
  { name: 'Back up or restore', icon: Archive, hash: '#/settings/data' },
  { name: 'Help', icon: CircleHelp, hash: '#/help' },
]

/** Every tool and screen by name, on Ctrl+K or ⌘K. */
export function CommandPalette() {
  const [open, setOpen] = useState(false)
  const [commands, setCommands] = useState<Command[]>([])
  const chosen = useRef<Command>(undefined)

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.repeat || event.key.toLowerCase() !== 'k') return
    // Another dialog has to be answered first.
    if (!open && document.querySelector('[role=dialog], [role=alertdialog], [role=menu]')) return
    event.preventDefault() // the browser would go to its search
    if (open) return setOpen(false)
    const now = window.location.hash || '#/'
    setCommands([
      ...commandsHere(),
      ...SCREENS.filter(({ hash }) => hash !== now).map(({ hash, ...screen }) => ({ ...screen, run: () => void (window.location.hash = hash) })),
    ])
    chosen.current = undefined
    setOpen(true)
  })
  useEffect(() => {
    const events = new AbortController()
    window.addEventListener('keydown', (event) => onKeyDown(event), { signal: events.signal, capture: true })
    return () => events.abort()
  }, [])

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        showCloseButton={false}
        className="top-[12dvh] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-md"
        onKeyDown={(event) => event.stopPropagation()} // its keys aren't for the document behind it
        onCloseAutoFocus={(event) => {
          if (!chosen.current) return
          // Once the dialog has gone, as what it does may open another or move the focus.
          event.preventDefault()
          chosen.current.run()
        }}
      >
        <DialogTitle className="sr-only">Commands</DialogTitle>
        <DialogDescription className="sr-only">Type to find a tool or a screen, then press Enter.</DialogDescription>
        <Finder
          commands={commands}
          onChoose={(command) => {
            chosen.current = command
            setOpen(false)
          }}
        />
      </DialogContent>
    </Dialog>
  )
}

const optionId = (at: number) => `command-${at}`

function Finder({ commands, onChoose }: { commands: Command[]; onChoose: (command: Command) => void }) {
  const [typed, setTyped] = useState('')
  const [at, setAt] = useState(0)
  const words = typed.toLowerCase().split(/\s+/)
  const found = commands.filter(({ name }) => words.every((word) => name.toLowerCase().includes(word)))
  useEffect(() => void document.getElementById(optionId(at))?.scrollIntoView({ block: 'nearest' }), [at])

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.nativeEvent.isComposing) return
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
    if (step) setAt((at + step + found.length) % (found.length || 1))
    else if (event.key === 'Enter' && found[at]) onChoose(found[at])
    else return
    event.preventDefault()
  }
  return (
    <>
      <div className="flex items-center gap-3 border-b px-4">
        <Search className="size-5 shrink-0 text-muted-foreground" strokeWidth={1.5} aria-hidden />
        <input
          role="combobox"
          aria-label="Find a tool or a screen"
          aria-expanded
          aria-controls="commands"
          aria-activedescendant={found[at] && optionId(at)}
          autoComplete="off"
          spellCheck={false}
          placeholder="Find a tool or a screen"
          value={typed}
          onChange={({ target }) => {
            setTyped(target.value)
            setAt(0)
          }}
          onKeyDown={onKeyDown}
          className="h-13 w-full min-w-0 bg-transparent text-base outline-none placeholder:text-muted-foreground"
        />
      </div>
      <ul id="commands" role="listbox" aria-label="Commands" className="max-h-[min(24rem,60dvh)] overflow-y-auto overscroll-contain p-2">
        {found.map((command, index) => {
          const { name, icon: Icon, keys } = command
          return (
            <li
              key={name}
              id={optionId(index)}
              role="option"
              aria-selected={index === at}
              onClick={() => onChoose(command)}
              onPointerMove={() => setAt(index)}
              className={cn('flex h-10 cursor-pointer items-center gap-3 rounded-md px-2.5 pointer-coarse:h-11', index === at && 'bg-accent text-accent-foreground')}
            >
              <Icon className="size-5 shrink-0 text-muted-foreground" strokeWidth={1.5} aria-hidden />
              {name}
              {keys && <kbd className="ml-auto font-sans text-xs text-muted-foreground">{keys}</kbd>}
            </li>
          )
        })}
      </ul>
      <p role="status" className={cn('text-pretty text-muted-foreground', !found.length && 'px-4 pb-4')}>
        {!found.length && 'No tool or screen matches that. Try another word.'}
      </p>
    </>
  )
}
