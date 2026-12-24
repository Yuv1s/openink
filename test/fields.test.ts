import { describe, expect, it } from 'vitest'
import { DATE_FORMATS, formatDay, idLineText, sizeIn, textOf, today } from '../src/lib/edit/text'

describe('a date', () => {
  it('is written in every format, without turning it into another day', () => {
    expect(DATE_FORMATS.map((format) => formatDay('2026-09-07', format))).toEqual([
      '7 Sep 2026',
      'September 7, 2026',
      '09/07/2026',
      '07/09/2026',
      '2026-09-07',
    ])
  })

  it('is the day it is where the person is', () => {
    // Either side of midnight on the device's own clock, whatever its time zone.
    expect(today(new Date(2026, 0, 5, 0, 1))).toBe('2026-01-05')
    expect(today(new Date(2026, 11, 31, 23, 59))).toBe('2026-12-31')
  })
})

describe('what an item says', () => {
  it('is its text, its date in its format, or nothing for ink', () => {
    expect(textOf({ type: 'email', props: { text: 'zoe@example.com', ink: '#000' } })).toBe('zoe@example.com')
    expect(textOf({ type: 'date', props: { day: '2026-12-17', format: 'MM/dd/yyyy', ink: '#000' } })).toBe('12/17/2026')
    expect(textOf({ type: 'signature', props: { pictureId: 'p', ink: '#000', idLine: true } })).toBeUndefined()
    expect(textOf({ type: 'text', props: { text: 'one\ntwo', ink: '#000' } })).toBe('one\ntwo')
    expect(textOf({ type: 'check', props: { ink: '#000' } })).toBeUndefined()
  })

  it('has a size that follows from its box and its lines, blank ones too', () => {
    expect(sizeIn(15, 'one')).toBe(12)
    expect(sizeIn(45, 'one\n\nthree')).toBe(12)
    expect(sizeIn(30, 'one\n')).toBe(12)
  })

  it('names the signer in the ID line once there is a name', () => {
    expect(idLineText('Zoe Ink', '2026-12-17', '3F9A-C21B')).toBe('Signed by Zoe Ink · 17 Dec 2026 · ID 3F9A-C21B')
    expect(idLineText('', '2026-12-17', '3F9A-C21B')).toBe('Signed · 17 Dec 2026 · ID 3F9A-C21B')
  })
})
