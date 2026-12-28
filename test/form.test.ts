import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFRawStream, PDFString, StandardFonts, TextAlignment, decodePDFRawStream, degrees, rgb, type PDFPage, type PDFRef } from '@cantoo/pdf-lib'
import { encode as encodePng } from '@cantoo/pdf-lib/upng'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { filledIn, isMark, isMissing, layField, readForm, saysOf, type Field } from '../src/lib/edit/form'
import { breakLines } from '../src/lib/edit/text'
import { readPdf, writePdf, type Filled } from '../src/lib/export/write'
import { createSelfSignedCertificate, createSessionId, signPdf } from '../src/lib/sign'
import { checkSignedPdf, outDir } from './helpers/pdftools'

const name = PDFName.of
const png = new Uint8Array(encodePng([new Uint8Array([0, 0, 0, 255]).buffer], 1, 1, 0))

/** A one-page PDF with a form on it. */
async function source(build: (doc: PDFDocument, page: PDFPage) => void | Promise<void>) {
  const doc = await PDFDocument.create()
  await build(doc, doc.addPage([612, 792]))
  return doc.save({ useObjectStreams: false })
}
const at = (x: number, y: number, width = 100, height = 20) => ({ x, y, width, height })

/** Puts a widget on a page as a file may have it, and in the form's list unless another field has it. */
function addWidget({ context, catalog }: PDFDocument, page: PDFPage, over: object) {
  const ref = context.register(context.obj({ Type: 'Annot', Subtype: 'Widget', Rect: [10, 10, 110, 30], ...over } as never))
  page.node.addAnnot(ref)
  if (!('Parent' in over)) catalog.getOrCreateAcroForm().addField(ref)
  return ref
}
/** A picture that is told apart by what it draws. */
const picture = ({ context }: PDFDocument, draws: string) => context.register(context.stream(draws, { Subtype: 'Form', BBox: [0, 0, 10, 10] }))

/** The form of a PDF, as the app opens it. */
async function open(pdf: Uint8Array) {
  const shown = await readPdf([{ pdf }])
  const doc = await getDocument({ data: shown.pdf.slice(), verbosity: 0 }).promise
  const pages = await Promise.all(Array.from({ length: doc.numPages }, (_, n) => doc.getPage(n + 1)))
  return { ...(await readForm(doc, shown.form)), pages: pages.map(({ view, userUnit }) => ({ view, userUnit })) }
}

/** The finished copy with these filled in, as the app makes it, but for the pictures: here they are all the same. */
async function fill(pdf: Uint8Array, values: Record<string, string>, flatten = false) {
  const { fields, pages } = await open(pdf)
  const filled = filledIn(fields, new Map(Object.entries(values))).map(({ field, value }): Filled => ({
    id: field.id,
    value: isMark(field) ? value === field.on : value,
    says: saysOf(field, value),
    picture: isMark(field) && !field.drawn ? undefined : 0,
    rotation: field.rotation,
  }))
  const written = await writePdf({ sources: [{ pdf }], pages, pictures: [png], stamps: [], filled, flatten })
  const doc = await PDFDocument.load(written.pdf, { updateMetadata: false })
  return { ...written, doc, fields: (await open(written.pdf)).fields, page: doc.getPage(0) }
}

const values = (fields: readonly Field[]) => Object.fromEntries(fields.map(({ name, value }) => [name, value]))
const widgetsOf = (page: PDFPage) => (page.node.Annots()?.asArray() ?? []).map((entry) => page.doc.context.lookup(entry, PDFDict))
const decoded = (stream: unknown) => Buffer.from(decodePDFRawStream(stream as PDFRawStream).decode()).toString('latin1')
const lookOf = (widget: PDFDict, state?: string) => {
  const normal = widget.lookup(name('AP'), PDFDict).lookup(name('N'))
  return decoded(state === undefined ? normal : (normal as PDFDict).lookup(name(state)))
}
const PAINTED = /^q .* cm \/Picture Do Q$/
/** What the page itself says now, in place of its fields. */
const saysIn = (page: PDFPage) =>
  decoded(page.node.Contents())
    .split('\n')
    .flatMap((line) => line.match(/^\/Span <<\/ActualText <(.*)>>> BDC/)?.[1] ?? [])
    .map((hex) => PDFHexString.of(hex).decodeText())

describe('reading a form', () => {
  it('finds every kind that can be filled in, where it is and as the file has it', async () => {
    const pdf = await source((doc, page) => {
      const form = doc.getForm()
      const text = form.createTextField('tenant.name')
      text.setText('Zoë')
      text.setMaxLength(40)
      text.setAlignment(TextAlignment.Right)
      text.addToPage(page, { ...at(50, 700), borderWidth: 2, borderColor: rgb(1, 0, 0), backgroundColor: rgb(0, 0, 1), textColor: rgb(0, 1, 0) })
      text.setFontSize(9)
      text.acroField.dict.set(name('TU'), PDFString.of('Your name'))
      const notes = form.createTextField('notes')
      notes.enableMultiline()
      notes.addToPage(page, { ...at(50, 600), rotate: degrees(90) })
      const code = form.createTextField('code')
      code.setMaxLength(6)
      code.enableCombing()
      code.addToPage(page, at(50, 500))
      const state = form.createDropdown('state')
      state.addOptions(['Texas', 'Ohio'])
      state.select('Ohio')
      state.addToPage(page, at(50, 400))
      const pet = form.createCheckBox('pet')
      pet.addToPage(page, at(50, 300, 10, 10))
      pet.check()
      const rent = form.createRadioGroup('rent')
      rent.addOptionToPage('Weekly', page, at(50, 200, 10, 10))
      rent.addOptionToPage('Monthly', page, at(80, 200, 10, 10))
      rent.select('Monthly')
      rent.acroField.dict.set(name('TU'), PDFString.of('Rent is paid'))
    })
    const { fields, partly } = await open(pdf)
    expect(partly).toBe(false)
    expect(fields.map(({ name, kind, label, value }) => [name, kind, label, value])).toEqual([
      ['tenant.name', 'text', 'Your name', 'Zoë'],
      ['notes', 'text', 'notes', ''],
      ['code', 'text', 'code', ''],
      ['state', 'choice', 'state', 'Ohio'],
      ['pet', 'check', 'pet', 'Yes'],
      ['rent', 'radio', 'Rent is paid: Weekly', '1'],
      ['rent', 'radio', 'Rent is paid: Monthly', '1'],
    ])
    const [text, notes, code, state, pet, weekly, monthly] = fields
    expect(text).toMatchObject({ page: 0, most: 40, align: 'right', size: 9, ink: '#00ff00', background: '#0000ff', cells: 0, multiLine: false })
    expect(text.border).toEqual({ ink: '#ff0000', width: 2, under: false })
    // With half its border on each side, as pdf-lib has it.
    expect([text.x, text.y, text.w, text.h]).toEqual([49, 71, 102, 22])
    expect(notes).toMatchObject({ multiLine: true, rotation: 270 })
    expect(code).toMatchObject({ cells: 6, most: 6 })
    expect(state.options).toEqual([{ value: 'Texas', label: 'Texas' }, { value: 'Ohio', label: 'Ohio' }])
    expect([pet.on, weekly.on, monthly.on]).toEqual(['Yes', '0', '1'])
    expect(fields.some(({ drawn }) => drawn)).toBe(false)
  })

  it('goes by the box and the unit of the page', async () => {
    const pdf = await source((doc, page) => {
      page.setCropBox(100, 200, 300, 400)
      page.node.set(name('UserUnit'), doc.context.obj(2))
      addWidget(doc, page, { FT: 'Tx', T: PDFString.of('a'), Rect: [110, 560, 210, 580], DA: PDFString.of('/F 10 Tf 0 g') })
    })
    const { fields } = await open(pdf)
    expect(fields).toMatchObject([{ x: 20, y: 40, w: 200, h: 40, size: 20 }])
  })

  it('has Tab go as the file does, or along the rows or columns of a page that asks for them', async () => {
    const order = async (tabs?: string) => {
      const pdf = await source((doc, page) => {
        if (tabs) page.node.set(name('Tabs'), name(tabs))
        // Two rows of two, which don't quite line up.
        const rects = { d: [200, 100, 300, 120], a: [50, 200, 150, 220], c: [55, 104, 155, 124], b: [195, 195, 295, 225] }
        for (const [called, Rect] of Object.entries(rects)) addWidget(doc, page, { FT: 'Tx', T: PDFString.of(called), Rect })
      })
      return (await open(pdf)).fields.map(({ name }) => name).join('')
    }
    expect([await order(), await order('S'), await order('R'), await order('C')]).toEqual(['dacb', 'dacb', 'abcd', 'acbd'])
  })

  it('says when something is there to be filled in, and cannot be here', async () => {
    const has = async (over: object) => {
      const { fields, partly } = await open(await source((doc, page) => void addWidget(doc, page, { T: PDFString.of('a'), ...over })))
      expect(fields).toEqual([])
      return partly
    }
    // A list box, a password, a file to pick, a field without a name, a checkbox that can't say when it is on.
    expect(await has({ FT: 'Ch', Opt: [PDFString.of('x')] })).toBe(true)
    expect(await has({ FT: 'Tx', Ff: 1 << 13 })).toBe(true)
    expect(await has({ FT: 'Tx', Ff: 1 << 20 })).toBe(true)
    expect(await has({ FT: 'Tx', T: PDFString.of('') })).toBe(true)
    expect(await has({ FT: 'Btn', Ff: 1 << 15 })).toBe(true)
    // Not meant to be: read-only, hidden, off the page, a button to press, a signature.
    expect(await has({ FT: 'Tx', Ff: 1 })).toBe(false)
    expect(await has({ FT: 'Tx', F: 2 })).toBe(false)
    expect(await has({ FT: 'Tx', Rect: [700, 10, 800, 30] })).toBe(false)
    expect(await has({ FT: 'Btn', Ff: 1 << 16 })).toBe(false)
    expect(await has({ FT: 'Sig' })).toBe(false)
  })

  it('takes names and words for what they are, and gives up on a form that goes round in circles', async () => {
    const pdf = await source((doc, page) => {
      addWidget(doc, page, { FT: 'Tx', T: PDFString.of('__proto__'), V: PDFString.of('a') })
      addWidget(doc, page, { FT: 'Ch', Ff: 1 << 17, T: PDFString.of('constructor'), TU: PDFString.of('<b>Pick</b>'), Opt: [[PDFString.of('x'), PDFHexString.fromText('se\u202Eno')]] })
      const loop = doc.context.nextRef()
      doc.context.assign(loop, doc.context.obj({ Parent: loop, T: PDFString.of('loop') }))
      addWidget(doc, page, { FT: 'Tx', Parent: loop })
    })
    const { fields } = await open(pdf)
    expect(fields.map(({ name, label, value }) => [name, label, value])).toEqual([
      ['__proto__', '__proto__', 'a'],
      ['constructor', '<b>Pick</b>', ''],
      ['loop', 'loop', ''],
    ])
    expect(fields[1].options).toEqual([{ value: 'x', label: 'se\ufffdno' }])
    const copy = await fill(pdf, { ['__proto__']: 'b', constructor: 'x', loop: 'c' })
    expect(copy.fields.map(({ value }) => value)).toEqual(['b', 'x', 'c'])
  })

  it('stops at more than a form has, and does not wait for ever', async () => {
    const places = { pages: [{ index: 0 }], buttons: new Map(), tips: new Map() }
    const widget = (n: number, options?: object[]) => {
      return { id: `${n}R`, subtype: 'Widget', fieldType: options ? 'Ch' : 'Tx', combo: true, fieldName: `f${n}`, fieldFlags: 0, annotationFlags: 4, rect: [0, 0, 9, 9], borderStyle: {}, options }
    }
    const doc = (widgets: unknown, userUnit = 1) => ({ getPage: async () => ({ view: [0, 0, 100, 100], userUnit, getAnnotations: () => widgets }) }) as unknown as PDFDocumentProxy
    const many = await readForm(doc(Array.from({ length: 5_001 }, (_, n) => widget(n))), places)
    expect([many.fields.length, many.partly]).toEqual([5_000, true])
    // Filled in before, that is not in the finished copy unseen. What went with a deleted page is no loss.
    expect(['f4999', 'f5000', 'gone'].map((name) => isMissing(many, [name]))).toEqual([false, true, false])
    const options = Array.from({ length: 30_000 }, (_, n) => ({ exportValue: `${n}`, displayValue: `${n}` }))
    const long = await readForm(doc([widget(1, options), widget(2, options), widget(3, options.slice(0, 9))]), places)
    expect([long.fields.map(({ name }) => name), long.partly]).toEqual([['f1', 'f3'], true])
    const wordy = await readForm(doc(Array.from({ length: 21 }, (_, n) => ({ ...widget(n), fieldValue: 'a'.repeat(10_000) }))), places)
    expect([wordy.fields.length, wordy.partly]).toEqual([20, true])
    const combs = await readForm(doc([200, 2 ** 31].map((maxLen, n) => ({ ...widget(n), comb: true, maxLen }))), places)
    expect([combs.fields.map(({ cells }) => cells), combs.partly]).toEqual([[200], true])
    expect(await readForm(doc([widget(1)], 1e308), places)).toEqual({ fields: [], partly: true, unread: new Set(['f1']) }) // endless in points

    vi.useFakeTimers()
    try {
      const reading = readForm(doc(new Promise(() => {})), places)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await reading).toEqual({ fields: [], partly: true })
    } finally {
      vi.useRealTimers()
    }
    const broken = await readForm(doc(Promise.reject(new Error('broken'))), places)
    expect(broken).toEqual({ fields: [], partly: true })
    expect([isMissing(broken, ['f1']), isMissing(broken, [])]).toEqual([true, false])
  })
})

describe('what is filled in on a form', () => {
  it('is held by its field, which shows it by a picture: text, several lines and a comb', async () => {
    const pdf = await source((doc, page) => {
      const form = doc.getForm()
      for (const [n, called] of ['one', 'lines', 'comb', 'left'].entries()) {
        const field = form.createTextField(called)
        if (called === 'lines') field.enableMultiline()
        if (called === 'comb') field.setMaxLength(4)
        if (called === 'comb') field.enableCombing()
        field.setText('was')
        field.addToPage(page, at(50, 700 - n * 100))
      }
      // The same value in other forms, which would be shown in place of it.
      const { dict } = form.getTextField('one').acroField
      dict.set(name('RV'), PDFString.of('<p>was</p>'))
    })
    const before = widgetsOf((await PDFDocument.load(pdf)).getPage(0))
    const { doc, page, fields } = await fill(pdf, { one: 'Zoë 署名', lines: 'a\nb', comb: '' })
    const form = doc.getForm()
    expect(['one', 'lines', 'comb', 'left'].map((called) => form.getTextField(called).getText() ?? '')).toEqual(['Zoë 署名', 'a\nb', '', 'was'])
    expect(values(fields)).toEqual({ one: 'Zoë 署名', lines: 'a\nb', comb: '', left: 'was' })
    expect(form.getTextField('one').acroField.dict.has(name('RV'))).toBe(false)
    const widgets = widgetsOf(page)
    expect(widgets.map((widget) => PAINTED.test(lookOf(widget)))).toEqual([true, true, true, false])
    expect(widgets.map((widget) => String(widget.get(name('Rect'))))).toEqual(before.map((widget) => String(widget.get(name('Rect')))))
  })

  it('turns checkboxes and radio buttons on and off by the pictures the file has', async () => {
    const pdf = await source((doc, page) => {
      const form = doc.getForm()
      for (const [n, called] of ['on', 'off', 'left'].entries()) {
        const box = form.createCheckBox(called)
        box.addToPage(page, at(50, 700 - n * 50, 10, 10))
        if (called === 'off') box.check()
      }
      const group = form.createRadioGroup('group')
      for (const [n, option] of ['a', 'b', 'c'].entries()) group.addOptionToPage(option, page, at(50 + n * 30, 500, 10, 10))
      group.select('c')
    })
    const looks = (page: PDFPage) => widgetsOf(page).map((widget) => decoded(widget.lookup(name('AP'), PDFDict).lookup(name('N'), PDFDict).values().map((ref) => page.doc.context.lookup(ref))[0]))
    const { doc, page, fields } = await fill(pdf, { on: 'Yes', off: '', group: '1' })
    const form = doc.getForm()
    expect(['on', 'off', 'left'].map((called) => form.getCheckBox(called).isChecked())).toEqual([true, false, false])
    expect(form.getRadioGroup('group').getSelected()).toBe('b')
    expect(widgetsOf(page).map((widget) => String(widget.get(name('AS'))))).toEqual(['/Yes', '/Off', '/Off', '/Off', '/1', '/Off'])
    expect(looks(page)).toEqual(looks((await PDFDocument.load(pdf)).getPage(0)))
    expect(values(fields)).toEqual({ on: 'Yes', off: '', left: '', group: '1' })
    // And a group with none of them on.
    expect((await fill(pdf, { group: '' })).doc.getForm().getRadioGroup('group').getSelected()).toBeUndefined()
  })

  it('has a picture made for a checkbox whose own does not say how large it is, which has no place on the page', async () => {
    const pdf = await source((doc, page) => {
      const tick = doc.context.register(doc.context.stream('0 0 5 5 re f', { Subtype: 'Form' }))
      addWidget(doc, page, { FT: 'Btn', T: PDFString.of('agree'), AS: 'Off', AP: { N: { Yes: tick } } })
    })
    expect((await open(pdf)).fields.map(({ on, drawn }) => [on, drawn])).toEqual([['Yes', true]])
    const { page, fields } = await fill(pdf, { agree: 'Yes' }, true)
    expect(saysIn(page)).toEqual(['✓'])
    expect(decoded(page.node.Contents())).toMatch(/ Do\b/)
    expect(fields).toEqual([])
  })

  it('has a picture made for a checkbox that has none to go by', async () => {
    const pdf = await source((doc, page) => {
      addWidget(doc, page, { FT: 'Btn', T: PDFString.of('bare') })
      addWidget(doc, page, { FT: 'Btn', T: PDFString.of('half'), Rect: [10, 50, 30, 70], AS: 'Off', AP: { N: { Sure: PDFString.of('no picture') } } })
    })
    const { fields } = await open(pdf)
    expect(fields.map(({ on, drawn, value }) => [on, drawn, value])).toEqual([['Yes', true, ''], ['Sure', true, '']])
    const on = await fill(pdf, { bare: 'Yes', half: 'Sure' })
    expect(widgetsOf(on.page).map((widget) => PAINTED.test(lookOf(widget, String(widget.get(name('AS'))).slice(1))))).toEqual([true, true])
    expect(values(on.fields)).toEqual({ bare: 'Yes', half: 'Sure' })
    const off = await fill(on.pdf, { bare: '' })
    expect(values(off.fields)).toEqual({ bare: '', half: 'Sure' })
  })

  it('gives a button that could be on in many ways only its own', async () => {
    const pdf = await source((doc, page) => {
      const N = Object.fromEntries(['A', 'B', 'C', 'Off'].map((state) => [state, picture(doc, state)]))
      addWidget(doc, page, { FT: 'Btn', T: PDFString.of('many'), AS: 'B', AP: { N } })
    })
    const { page, fields } = await fill(pdf, { many: '' })
    const looks = widgetsOf(page)[0].lookup(name('AP'), PDFDict).lookup(name('N'), PDFDict)
    expect(looks.keys().map(String).sort()).toEqual(['/B', '/Off'])
    expect(fields[0]).toMatchObject({ on: 'B', value: '' })
  })

  it('keeps the value of a choice, and shows its words', async () => {
    const pdf = await source((doc, page) => {
      const Opt = [[PDFString.of('TX'), PDFString.of('Texas')], [PDFString.of('OH'), PDFString.of('Ohio')]]
      addWidget(doc, page, { FT: 'Ch', Ff: 1 << 17, T: PDFString.of('state'), Opt, V: PDFString.of('TX'), I: [0] })
    })
    const { fields, doc, page } = await fill(pdf, { state: 'OH' })
    expect(fields[0]).toMatchObject({ value: 'OH', options: [{ value: 'TX', label: 'Texas' }, { value: 'OH', label: 'Ohio' }] })
    expect(widgetsOf(page)[0].has(name('I'))).toBe(false)
    expect(doc.catalog.getAcroForm()!.getAllFields()).toHaveLength(1)
    expect(saysIn((await fill(pdf, { state: 'OH' }, true)).page)).toEqual(['Ohio'])
  })

  it('goes by the whole name of a field, and to each place that shows it', async () => {
    const pdf = await source((doc, page) => {
      const form = doc.getForm()
      for (const [n, called] of ['tenant.name', 'landlord.name'].entries()) form.createTextField(called).addToPage(page, at(50, 700 - n * 100))
      const twice = form.createTextField('twice')
      twice.addToPage(page, at(50, 500))
      twice.addToPage(doc.addPage([612, 792]), at(50, 500))
    })
    const { doc, fields, page } = await fill(pdf, { 'tenant.name': 'Zoe', twice: 'both' })
    expect(fields.map(({ name, page, value }) => [name, page, value])).toEqual([
      ['tenant.name', 0, 'Zoe'],
      ['landlord.name', 0, ''],
      ['twice', 0, 'both'],
      ['twice', 1, 'both'],
    ])
    const [, , first] = widgetsOf(page)
    const [second] = widgetsOf(doc.getPage(1))
    expect([first, second].map((widget) => PAINTED.test(lookOf(widget)))).toEqual([true, true])
    expect([first, second].some((widget) => widget.has(name('V')))).toBe(false) // the field has it, once
  })

  it('becomes part of the page when it is flattened, and the rest stays to be filled in', async () => {
    const pdf = await source(async (doc, page) => {
      page.drawText('The page', { font: await doc.embedFont(StandardFonts.Helvetica) })
      const form = doc.getForm()
      for (const [n, called] of ['a.name', 'a.date', 'b.name'].entries()) form.createTextField(called).addToPage(page, at(50, 700 - n * 100))
      const box = form.createCheckBox('box')
      box.addToPage(page, at(50, 300, 10, 10))
      const group = form.createRadioGroup('group')
      for (const [n, option] of ['x', 'y'].entries()) group.addOptionToPage(option, page, at(50 + n * 30, 200, 10, 10))
    })
    const { doc, page, fields, removed } = await fill(pdf, { 'a.name': 'Zoe', 'b.name': '', box: 'Yes', group: '1' }, true)
    expect(removed).toEqual([])
    expect(saysIn(page)).toEqual(['Zoe', '', '✓', '', '✓'])
    expect(fields.map(({ name }) => name)).toEqual(['a.date'])
    expect(widgetsOf(page)).toHaveLength(1)
    // Nothing is left of the others in the form either.
    expect(doc.getForm().getFields().map((field) => field.getName())).toEqual(['a.date'])
    expect(doc.catalog.getAcroForm()!.getAllFields()).toHaveLength(2) // it and the one it is under
  })

  it('is over what it is on: a field that shows something there goes on the page too, and an empty one stays', async () => {
    const pdf = await source((doc, page) => {
      const field = (called: string, rect: number[], more = {}) => addWidget(doc, page, { FT: 'Tx', T: PDFString.of(called), Rect: rect, ...more })
      field('mine', [100, 100, 200, 120])
      field('shows', [150, 110, 250, 130], { V: PDFString.of('x'), AP: { N: picture(doc, '1 0 0 rg 0 0 5 5 re f') } })
      field('blank', [180, 100, 280, 120], { AP: { N: picture(doc, '/Tx BMC EMC') } })
      // Some readers draw a value whatever the picture is, which would cover what was signed.
      field('hides', [150, 90, 250, 110], { V: PDFString.of('No'), AP: { N: picture(doc, '/Tx BMC EMC') } })
      field('beside', [200, 100, 300, 120], { V: PDFString.of('y'), AP: { N: picture(doc, '0 0 5 5 re f') } }) // they share an edge
    })
    const { doc, fields, page } = await fill(pdf, { mine: 'Zoe' }, true)
    expect(fields.map(({ name }) => name)).toEqual(['blank', 'beside'])
    expect(doc.getForm().getFields().map((field) => field.getName())).toEqual(['blank', 'beside']) // nor what the others held
    expect(saysIn(page)).toEqual(['Zoe'])
    expect(decoded(page.node.Contents()).match(/ Do\b/g)).toHaveLength(4) // the page, and the three that went on it
  })

  it('leaves the form when something placed covers it, but not where another place of it stays', async () => {
    const pdf = await source((doc, page) => {
      const form = doc.getForm()
      for (const [called, y] of [['secret', 700], ['twice', 660], ['clear', 300]] as const) {
        const field = form.createTextField(called)
        field.setText(called)
        field.addToPage(page, at(50, y))
        if (called === 'twice') field.addToPage(page, at(50, 200))
      }
    })
    const { pages } = await open(pdf)
    const stamp = { page: 0, picture: 0, says: 'over', rotation: 0, x: 40, y: 80, w: 200, h: 70 } as const
    const written = await writePdf({ sources: [{ pdf }], pages, pictures: [png], stamps: [stamp], flatten: false })
    const doc = await PDFDocument.load(written.pdf, { updateMetadata: false })
    expect(widgetsOf(doc.getPage(0))).toHaveLength(2)
    expect(doc.getForm().getFields().map((field) => field.getName())).toEqual(['twice', 'clear'])
    expect(doc.getForm().getTextField('twice').getText()).toBe('twice')
  })

  it('changes the order of what is on a page only where something else would cover it', async () => {
    const order = async (second: number[], values: Record<string, string>) => {
      const pdf = await source((doc, page) => {
        addWidget(doc, page, { FT: 'Tx', T: PDFString.of('first'), Rect: [100, 100, 200, 120] })
        addWidget(doc, page, { FT: 'Tx', T: PDFString.of('second'), Rect: second })
        addWidget(doc, page, { FT: 'Tx', T: PDFString.of('third'), Rect: [100, 500, 200, 520] })
      })
      return (await fill(pdf, values)).fields.map(({ name }) => name).join(' ')
    }
    expect(await order([100, 119.5, 200, 140], { first: 'x' })).toBe('first second third') // fields often touch
    expect(await order([100, 110, 200, 130], { first: 'x' })).toBe('second third first')
    expect(await order([100, 110, 200, 130], { second: 'x' })).toBe('first second third')
    expect(await order([100, 110, 200, 130], { first: 'x', second: 'x', third: 'x' })).toBe('first second third')
  })

  it('leaves every other field as it was, and one for a signature', async () => {
    const pdf = await source((doc, page) => {
      addWidget(doc, page, { FT: 'Tx', T: PDFString.of('mine') })
      addWidget(doc, page, { FT: 'Sig', T: PDFString.of('sign here'), Rect: [10, 200, 110, 230] })
      addWidget(doc, page, { FT: 'Tx', Ff: 1, T: PDFString.of('fixed'), V: PDFString.of('No. 7'), Rect: [10, 300, 110, 330], AP: { N: picture(doc, 'BT ET 1 0 0 rg') } })
      addWidget(doc, page, { FT: 'Ch', T: PDFString.of('list'), Opt: [PDFString.of('x')], Rect: [10, 400, 110, 430] })
    })
    const others = (page: PDFPage) => widgetsOf(page).filter((widget) => String(widget.get(name('T'))) !== '(mine)').map((widget) => String(widget).replace(/\d+ 0 R/g, 'ref'))
    const before = others((await PDFDocument.load((await readPdf([{ pdf }])).pdf)).getPage(0))
    expect(before).toHaveLength(3)
    for (const flatten of [false, true]) expect(others((await fill(pdf, { mine: 'Zoe' }, flatten)).page)).toEqual(before)
  })

  it('is refused for a place that is not in the document', async () => {
    const pdf = await source((doc, page) => void addWidget(doc, page, { FT: 'Tx', T: PDFString.of('a') }))
    const pages = [{ view: [0, 0, 612, 792], userUnit: 1 }]
    const filled: Filled[] = [{ id: '9999R', value: 'x', says: 'x', picture: 0, rotation: 0 }]
    await expect(writePdf({ sources: [{ pdf }], pages, pictures: [png], stamps: [], filled })).rejects.toThrow('not in the document')
  })

  it('has a place once that a page lists twice, and one on each page that lists it', async () => {
    const pdf = await source((doc, page) => {
      const place = addWidget(doc, page, { FT: 'Tx', T: PDFString.of('a') })
      page.node.addAnnot(place)
      doc.addPage([612, 792]).node.addAnnot(place)
    })
    expect((await open(pdf)).fields.map(({ name, page }) => [name, page])).toEqual([['a', 0], ['a', 1]])
    const { doc } = await fill(pdf, { a: 'Zoe' }, true)
    expect(doc.getPages().map((page) => new Set(saysIn(page)))).toEqual([new Set(['Zoe']), new Set(['Zoe'])])
  })

  it('survives a form whose fields are nested deeply and go round in circles', async () => {
    const pdf = await source((doc, page) => {
      const { context } = doc
      const top = context.nextRef()
      let Parent: PDFRef = top
      context.assign(top, context.obj({ T: PDFString.of('t'), Kids: [] }))
      for (let n = 0; n < 1_000; n++) {
        const ref = context.register(context.obj({ T: PDFString.of('t'), Parent, Kids: [top] }))
        context.lookup(Parent, PDFDict).set(name('Kids'), context.obj([ref, top]))
        Parent = ref
      }
      doc.catalog.getOrCreateAcroForm().addField(top)
      addWidget(doc, page, { FT: 'Tx', T: PDFString.of('a') })
    })
    const { page, fields } = await fill(pdf, { a: 'Zoe' }, true)
    expect(saysIn(page)).toEqual(['Zoe'])
    expect(fields).toEqual([])
  })

  it.each([true, false])('passes what checks a signed PDF, flattened: %s', { timeout: 60_000 }, async (flatten) => {
    const pdf = await source((doc, page) => {
      const form = doc.getForm()
      for (const [n, called] of ['a.name', 'a.date'].entries()) form.createTextField(called).addToPage(page, at(50, 700 - n * 100))
      form.createCheckBox('box').addToPage(page, at(50, 300, 10, 10))
      const group = form.createRadioGroup('group')
      for (const [n, option] of ['x', 'y'].entries()) group.addOptionToPage(option, page, at(50 + n * 30, 200, 10, 10))
    })
    const filled = await fill(pdf, { 'a.name': 'Zoë', box: 'Yes', group: '0' }, flatten)
    const { certificate, keyPair } = await createSelfSignedCertificate({ name: 'Zoe Ink', email: 'zoe@example.com', keyType: 'p-256' })
    const signed = await signPdf(filled.pdf, { privateKey: keyPair.privateKey, certificateChain: [certificate], sessionId: createSessionId(), signingTime: new Date() })
    mkdirSync(outDir, { recursive: true })
    const file = path.join(outDir, `form-${flatten ? 'flat' : 'fields'}.pdf`)
    writeFileSync(file, signed)
    checkSignedPdf(file)
  })
})

it('looks only at the start of a tooltip that is very long', async () => {
  const pdf = await source((doc, page) => {
    addWidget(doc, page, { FT: 'Tx', T: PDFString.of('a'), TU: PDFString.of('x'.repeat(100_000)) })
  })
  expect([...(await readPdf([{ pdf }])).form.tips.values()]).toEqual([`${'x'.repeat(200)}… (100000 characters)`])
})

it('reads a tooltip that many fields share only once', async () => {
  const pdf = await source((doc, page) => {
    const tip = doc.context.register(PDFString.of('Shared by all'))
    for (let n = 0; n < 20; n++) addWidget(doc, page, { FT: 'Tx', T: PDFString.of(`f${n}`), TU: tip })
  })
  const decode = vi.spyOn(PDFString.prototype, 'decodeText')
  const { tips } = (await readPdf([{ pdf }])).form
  const times = decode.mock.results.filter(({ value }) => value === 'Shared by all').length
  decode.mockRestore()
  expect([tips.size, times]).toEqual([20, 1])
})

describe('how a field looks', () => {
  // Every letter is half as wide as the text is high, and stands four fifths down its line.
  let measured = 0 // letters
  beforeAll(() => {
    const ruler = { font: '', measureText: (text: string) => {
      measured += text.length
      const size = Number(/^(\d+)px/.exec(ruler.font)![1])
      return { width: (text.length * size) / 2, fontBoundingBoxAscent: size, fontBoundingBoxDescent: size / 4 }
    } }
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => ruler }) })
  })
  afterAll(() => void vi.unstubAllGlobals())

  const field: Field = {
    ...{ id: '1R', name: 'a', label: 'a', kind: 'text', page: 0, rotation: 0, value: '', on: '', options: [], drawn: false },
    ...{ x: 0, y: 0, w: 104, h: 20, multiLine: false, cells: 0, most: 100, align: 'left', size: 0, ink: '#000000' },
  }
  const look = (value: string, over: Partial<Field> = {}) => layField({ ...field, ...over }, value)

  it('has one line in the middle, at the size of the form or one that is easy to read', () => {
    expect(look('abcd')).toMatchObject({ w: 104, h: 20, size: 12, lines: [{ text: 'abcd', x: 2, y: 14.5 }] })
    expect(look('abcd', { size: 8 })).toMatchObject({ size: 8, lines: [{ x: 2, y: 13 }] })
    expect(look('a\nb').lines).toEqual([{ text: 'a b', x: 2, y: 14.5 }])
    expect(look('abcd', { align: 'center' }).lines[0].x).toBe(40)
    expect(look('abcd', { align: 'right' }).lines[0].x).toBe(78)
  })

  it('gets smaller until everything fits, across and down', () => {
    expect(look('a'.repeat(40), { size: 12 }).size).toBe(5) // 100 points for 40 letters of half its size
    expect(look('abcd', { h: 12 }).size).toBe(8)
    const text = 'some words that need a few lines\nand one more line that is a little longer'
    const { size, lines } = look(text, { h: 40, multiLine: true, size: 12 })
    expect(size).toBeLessThan(12)
    expect(lines.length).toBeGreaterThan(2)
    expect(lines.map((line) => line.text).join(' ')).toBe(text.replace('\n', ' '))
    for (const line of lines) expect((line.text.length * size) / 2).toBeLessThanOrEqual(100)
    expect(lines.at(-1)!.y).toBeLessThan(39)
    expect(look('one\ntwo', { h: 60, multiLine: true })).toMatchObject({ size: 12, lines: [{ text: 'one', x: 2, y: 13 }, { text: 'two', x: 2, y: 28 }] })
  })

  it('looks at a long text only a few times, however narrow its field', () => {
    for (const [w, h] of [[6, 14_000], [24, 2_000], [204, 100]]) {
      measured = 0
      const { lines } = look('some words '.repeat(900), { w, h, multiLine: true })
      expect(lines.length).toBeGreaterThan(5)
      expect(measured).toBeLessThan(500_000) // it was millions
    }
    expect(look('\n'.repeat(200_000), { multiLine: true }).lines).toHaveLength(200_001)
  })

  it('breaks lines at a space, else in a word, and never in one that fits', () => {
    const broken = (text: string, letters: number) => breakLines(text, letters * 5, 10)
    for (const [text, letters, lines] of [
      ['', 3, ''],
      ['a', 0, 'a'],
      ['abc', 0, 'a\nb\nc'],
      ['abcdefg', 3, 'abc\ndef\ng'],
      ['one two three', 7, 'one two\nthree'],
      [' ab cd', 3, ' ab\ncd'],
      ['one\n\ntwo', 9, 'one\n\ntwo'],
      ['a😀b', 2, 'a😀\nb'],
    ] as const) expect(broken(text, letters)).toBe(lines)
    // A family is one picture, narrower than what it is made of.
    const ruler = document.createElement('canvas').getContext('2d')!
    const usual = ruler.measureText
    ruler.measureText = (text) => usual(text === '👨‍👩‍👧' ? 'ab' : text)
    expect(broken('👨‍👩‍👧', 2)).toBe('👨‍👩‍👧')
    ruler.measureText = usual
  })

  it('has a size to type in while it is empty', () => {
    for (const over of [{}, { cells: 8 }, { multiLine: true }, { align: 'right' }] as const) expect(look('', over).size).toBe(12)
  })

  it('puts each letter of a comb in the middle of its cell, more of them than it has too', () => {
    expect(look('ab', { cells: 4 }).lines).toEqual([{ text: 'a', x: 10, y: 14.5 }, { text: 'b', x: 36, y: 14.5 }])
    expect(look('abcdefgh', { cells: 4 }).lines.at(-1)!.x).toBe(94.5)
    expect(look('W', { cells: 26 }).size).toBe(8) // no wider than a cell
  })

  it('reads along the longer side of a field that is turned', () => {
    expect(look('abcd', { w: 20, h: 104, rotation: 90 })).toMatchObject({ w: 104, h: 20, lines: [{ x: 2, y: 14.5 }] })
  })

  it('shows the words of a choice, and the text of one that is not offered', () => {
    const options = [{ value: 'TX', label: 'Texas' }]
    expect(look('TX', { kind: 'choice', options }).lines[0].text).toBe('Texas')
    expect(look('OH', { kind: 'choice', options }).lines[0].text).toBe('OH')
  })

  it('has the background and border of the form, and a mark when it is on', () => {
    const border = { ink: '#ff0000', width: 2, under: false }
    const shapes = (over: Partial<Field>, value = '') => look(value, over).shapes
    expect(shapes({})).toEqual([])
    expect(shapes({ background: '#eeeeee', border })).toEqual([{ path: 'M1 1H103V19H1Z', fill: '#eeeeee', ink: '#ff0000', width: 2 }])
    expect(shapes({ cells: 2, border })[1].path).toBe('M52 0V20')
    expect(shapes({ border: { ...border, under: true } })[1].path).toBe('M0 19H104')
    for (const kind of ['check', 'radio'] as const) {
      const mark = { kind, on: 'Yes', w: 20, border }
      expect(shapes(mark)).toHaveLength(1)
      expect(shapes(mark, 'Yes')).toHaveLength(2)
    }
  })
})
