import { expect, test } from 'vitest'
import { ago } from '../src/lib/ago'

const NOW = new Date(2026, 11, 18, 12).getTime()
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

test.each([
  [-5, 'just now'], // a stored time can be a moment ahead of the clock
  [59_999, 'just now'],
  [5 * MINUTE, '5 min. ago'],
  [HOUR - 1, '59 min. ago'],
  [HOUR, '1 hr. ago'],
  [DAY - 1, '23 hr. ago'],
  [DAY, 'yesterday'],
  [6 * DAY, '6 days ago'],
  [7 * DAY, 'Dec 11, 2026'],
])('%i ms ago reads "%s"', (elapsed, words) => {
  expect(ago(NOW - elapsed, NOW)).toBe(words)
})
