import { useEffect, useRef } from 'react'
import type { LucideIcon } from 'lucide-react'

export const MOD = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl+'

export interface Command {
  name: string
  icon: LucideIcon
  /** The keys that do the same. */
  keys?: string
  run: () => void
}

let here: () => Command[] = () => []

/** What the screen that is shown can do now. */
export const commandsHere = () => here()

/** Adds what this screen can do to the command palette, which asks each time it opens. */
export function useCommands(get: () => Command[]) {
  const latest = useRef(get)
  useEffect(() => void (latest.current = get))
  useEffect(() => {
    here = () => latest.current()
    return () => void (here = () => [])
  }, [])
}
