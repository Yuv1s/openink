import { useEffect, useRef } from 'react'
import type { LucideIcon } from 'lucide-react'
import type { ItemType } from '@/lib/edit/items'

export const MOD = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl+'

// What places each in the middle of the view (D54).
export const LETTERS: Record<string, ItemType> = {
  s: 'signature',
  i: 'initials',
  d: 'date',
  n: 'name',
  e: 'email',
  c: 'company',
  j: 'title',
  t: 'text',
  v: 'check',
  x: 'cross',
  w: 'whiteout',
  h: 'highlight',
  g: 'image',
  p: 'drawing',
}
export const LETTER = Object.fromEntries(Object.entries(LETTERS).map(([letter, type]) => [type, letter.toUpperCase()])) as Record<ItemType, string>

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
