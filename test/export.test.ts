import { readFileSync } from 'node:fs'
import path from 'node:path'
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFString, decodePDFRawStream, type PDFPage } from '@cantoo/pdf-lib'
import { encode as encodePng } from '@cantoo/pdf-lib/upng'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { describe, expect, it, vi } from 'vitest'
import { finish } from '../src/lib/export'
import { until } from '../src/lib/writer/until'
import { PictureTooLarge, readPdf, writePdf, type Stamp } from '../src/lib/export/write'
import { normalizePdf } from '../src/lib/sign'
import { repoRoot } from './helpers/pdftools'

vi.mock('../src/lib/writer/worker?worker&url', () => ({ default: 'Nothing here gets as far as writing' }))

const name = PDFName.of
const png = new Uint8Array(encodePng([new Uint8Array([0, 0, 0, 255]).buffer], 1, 1, 0))
const letter = { view: [0, 0, 612, 792], userUnit: 1 }
const stamp: Stamp = { page: 0, x: 100, y: 50, w: 200, h: 40, rotation: 0, picture: 0, says: 'Jane Doe' }
const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1')

async function source(build: (doc: PDFDocument, page: PDFPage) => void = () => {}) {
  const doc = await PDFDocument.create()
  build(doc, doc.addPage([612, 792]))
  return doc.save({ useObjectStreams: false })
}
const write = (pdf: Uint8Array, stamps = [stamp], pages = [letter]) => writePdf({ sources: [{ pdf }], pages, pictures: [png], stamps })
const readOne = (pdf: Uint8Array) => readPdf([{ pdf }])
const read = (pdf: Uint8Array) => PDFDocument.load(pdf, { updateMetadata: false })

const decoded = (stream: unknown) => latin1(decodePDFRawStream(stream as PDFRawStream).decode())
/** What is drawn on a page: the lines of its content, and by name what they draw. */
function drawnOn({ node }: PDFPage) {
  const lines = decoded(node.Contents()).split('\n')
  const objects = node.Resources()!.lookup(name('XObject'), PDFDict)
  return { lines, objects, own: objects.lookup(name(lines[0].match(/^\/(\S+) Do$/)![1])) as PDFRawStream }
}

describe('what is placed', () => {
  const place = async (over: Partial<Stamp>, box = letter) => {
    const { pdf } = await write(await source(), [{ ...stamp, ...over }], [box])
    return drawnOn((await read(pdf)).getPage(0)).lines.at(-1)!.match(/q (.*) cm/)![1].split(' ').map(Number)
  }

  it('goes where it is on the page, from the bottom left', async () => {
    expect(await place({})).toEqual([200, 0, 0, 40, 100, 702])
  })
  it('turns inside its rectangle', async () => {
    expect(await place({ rotation: 90 })).toEqual([0, -40, 200, 0, 100, 742])
    expect(await place({ rotation: 180 })).toEqual([-200, 0, 0, -40, 300, 742])
    expect(await place({ rotation: 270 })).toEqual([0, 40, -200, 0, 300, 702])
  })
  it('follows an offset box and a page unit', async () => {
    expect(await place({}, { view: [10, 20, 310, 420], userUnit: 2 })).toEqual([100, 0, 0, 20, 60, 375])
  })

  it.each([
    ['saves left open', 'Q 2 0 0 2 0 0 cm q q'],
    ['saves told apart by NUL', 'q\0 2 0 0 2 0 0 cm q\0'],
    ['a string that never ends', '2 0 0 2 0 0 cm (never closed'],
    ['an image that never ends', 'BI /W 1 /H 1 ID '],
  ])('is out of reach of the page: %s', async (_, hostile) => {
    const pdf = await source(({ context }, page) => {
      page.node.set(name('Contents'), context.obj(['1 0 0 rg', hostile].map((text) => context.register(context.stream(text)))))
    })
    const { lines, own } = drawnOn((await read((await write(pdf)).pdf)).getPage(0))
    expect(own.dict.get(name('Subtype'))).toBe(name('Form')) // which gives back the state it was given, wherever it ends
    expect(decoded(own)).toBe(`1 0 0 rg\n${hostile}\n`)
    expect(lines).toHaveLength(2)
    expect(lines[1]).toMatch(/^\/Span .* BDC q 200 0 0 40 100 702 cm \/\S+ Do Q EMC$/)
  })

  it('has a name the page cannot have used, and is not among what its content can draw', async () => {
    const pdf = await source(({ context }, page) => {
      page.node.set(name('Contents'), context.register(context.stream('/OpenInk0 Do')))
    })
    const names = async () => {
      const { objects, own } = drawnOn((await read((await write(pdf)).pdf)).getPage(0))
      expect(own.dict.lookup(name('Resources'), PDFDict).has(name('XObject'))).toBe(false)
      return objects.keys().map(String)
    }
    const [first, second] = [await names(), await names()]
    expect(first).toHaveLength(2)
    expect(first.filter((key) => second.includes(key))).toEqual([]) // new each time
  })

  it('leaves pages that share resources, and pages with nothing on them, as they were', async () => {
    const pdf = await source((doc, page) => {
      const shared = doc.context.register(doc.context.obj({ XObject: {} }))
      page.node.set(name('Resources'), shared)
      doc.addPage([612, 792]).node.set(name('Resources'), shared)
    })
    const doc = await read((await write(pdf, [stamp], [letter, letter])).pdf)
    const names = doc.getPages().map(({ node }) => node.Resources()!.lookup(name('XObject'), PDFDict).keys().length)
    expect(names).toEqual([2, 0])
  })

  it('keeps a tagged page readable: its structure follows its content', async () => {
    const pdf = await source((doc, page) => {
      const { context, catalog } = doc
      const other = doc.addPage([612, 792])
      page.node.set(name('StructParents'), context.obj(0))
      other.node.set(name('StructParents'), context.obj(1))
      const element = (Pg: PDFPage, K: unknown) => context.register(context.obj({ Type: 'StructElem', S: 'P', Pg: Pg.ref, K } as never))
      const one = element(page, 0)
      const several = element(page, [1, { Type: 'MCR', MCID: 2 }, { Type: 'MCR', Pg: other.ref, MCID: 0 }])
      const elsewhere = element(other, 1)
      const Kids = [context.register(context.obj({ Nums: [0, [one, several, several], 1, [several, elsewhere]] }))]
      catalog.set(name('StructTreeRoot'), context.obj({ Type: 'StructTreeRoot', K: [one, several, elsewhere], ParentTree: { Kids } }))
    })
    const doc = await read((await write(pdf, [stamp], [letter, letter])).pdf)
    const [page, other] = doc.getPages()
    const { objects, lines, own } = drawnOn(page)
    expect(own.dict.lookup(name('StructParents'), PDFNumber).asNumber()).toBe(0)
    expect(page.node.has(name('StructParents'))).toBe(false)
    expect(other.node.lookup(name('StructParents'), PDFNumber).asNumber()).toBe(1)
    const form = objects.get(name(lines[0].slice(1, -3)))
    const elements = doc.catalog.lookup(name('StructTreeRoot'), PDFDict).lookup(name('K'), PDFArray)
    const [one, several, elsewhere] = [0, 1, 2].map((at) => elements.lookup(at, PDFDict))
    const content = (kid: PDFDict) => [String(kid.get(name('MCID'))), kid.get(name('Stm'))]
    expect(content(one.lookup(name('K'), PDFDict))).toEqual(['0', form])
    const kids = several.lookup(name('K'), PDFArray)
    expect([0, 1, 2].map((at) => content(kids.lookup(at, PDFDict)))).toEqual([['1', form], ['2', form], ['0', undefined]])
    expect(String(elsewhere.get(name('K')))).toBe('1')
  })

  describe('is on top of what the page already had on it', () => {
    /** One annotation, written with what it shows; the stamp covers 100 to 300 by 702 to 742. */
    const withOne = async (over: object, shows?: object, places: object = { BBox: [0, 0, 10, 10] }, form?: object) => {
      const pdf = await source(({ context, catalog }, page) => {
        if (form) catalog.set(name('AcroForm'), context.obj(form as never))
        const N = shows ?? context.register(context.stream('SHOWN', { ...places }))
        const annotation = context.obj({ Type: 'Annot', Subtype: 'FreeText', Rect: [110, 710, 210, 730], AP: { N }, ...over } as never)
        page.node.set(name('Annots'), context.obj([context.register(annotation)]))
      })
      const { pdf: out, removed } = await write(pdf)
      const page = (await read(out)).getPage(0)
      return { ...drawnOn(page), removed, left: page.node.Annots()!.asArray().map((_, index) => page.node.Annots()!.lookup(index, PDFDict)) }
    }

    it('which becomes part of the page, where it was', async () => {
      const { lines, objects, left, removed } = await withOne({})
      expect(lines).toHaveLength(3)
      const [, cm, drawn] = lines[1].match(/^q (.*) cm \/(\S+) Do Q$/)!
      expect(cm).toBe('10 0 0 2 110 710')
      expect(decoded(objects.lookup(name(drawn)))).toBe('SHOWN')
      expect(lines[2]).toMatch(/^\/Span /)
      expect(left).toEqual([])
      expect(removed).toEqual([])
    })
    it('turned and moved as its own matrix says', async () => {
      const { lines } = await withOne({}, undefined, { BBox: [0, 0, 10, 20], Matrix: [0, 1, -1, 0, 5, 5] })
      expect(lines[1]).toMatch(/^q 5 0 0 2 185 700 cm /) // its box becomes -15 to 5 by 5 to 15
    })
    it('however small a scale that takes, and never where no number can say it', async () => {
      const { lines } = await withOne({}, undefined, { BBox: [0, 0, 1e8, 1e8] })
      expect(lines[1]).toMatch(/^q 0\.000001 0 0 0\.0000002 110 710 cm /)
      const { lines: none, removed } = await withOne({}, undefined, { BBox: [0, 0, 1e-20, 10] })
      expect(none).toHaveLength(2)
      expect(removed).toEqual(['notes'])
    })
    it('a form field as the reader showed it, or else named if it said something', async () => {
      const widget = (over: object, form: object = {}) => withOne({ Subtype: 'Widget', FT: 'Tx', ...over }, undefined, undefined, form)
      const V = PDFString.of('1,000')
      const own = await widget({ V })
      expect([own.lines.length, own.removed]).toEqual([3, []])
      // Its picture may say something else than its value, which is what was shown.
      const redrawn = await widget({ V }, { NeedAppearances: true })
      expect([redrawn.lines.length, redrawn.removed]).toEqual([2, ['notes']])
      for (const said of [{ V }, { Parent: { V } }, { MK: { BG: [1] } }]) expect((await widget({ AP: {}, ...said })).removed).toEqual(['notes'])
      for (const empty of [{}, { V: PDFString.of('') }, { V: 'Off' }]) expect((await widget({ AP: {}, ...empty })).removed).toEqual([])
    })
    it('unless it was hidden', async () => {
      for (const F of [2, 32]) {
        const { lines, left } = await withOne({ F })
        expect(lines).toHaveLength(2)
        expect(left).toEqual([])
      }
    })
    it('and what is elsewhere stays as it is', async () => {
      const { lines, left, removed } = await withOne({ Rect: [110, 100, 210, 130] })
      expect(lines).toHaveLength(2)
      expect(left).toHaveLength(1)
      expect(removed).toEqual([])
    })
    it('and a note each reader draws its own way goes, and is named, wherever its strokes reach', async () => {
      const far = { Subtype: 'Ink', Rect: [0, 0, 9, 9], InkList: [[1, 1, 150, 720]] }
      const aside = { AP: {}, Subtype: 'Line', Rect: [110, 100, 210, 130] }
      const wide = [{ BS: { W: 80 } }, { Border: [0, 0, 80] }, { LL: 900 }].map((over) => ({ ...aside, ...over }))
      expect((await withOne(aside)).removed).toEqual([])
      for (const over of [{ AP: {} }, { AP: {}, Rect: [1] }, { AP: {}, ...far }, ...wide]) {
        const { lines, left, removed } = await withOne(over)
        expect(lines).toHaveLength(2)
        expect(left).toEqual([])
        expect(removed).toEqual(['notes'])
      }
    })
    it('even when the list of its strokes holds itself', async () => {
      const pdf = await source(({ context }, page) => {
        const InkList = context.obj([150, 720])
        InkList.push(context.register(InkList))
        page.node.set(name('Annots'), context.obj([{ Type: 'Annot', Subtype: 'Ink', Rect: [0, 0, 9, 9], InkList }] as never))
      })
      expect((await write(pdf)).removed).toEqual(['notes'])
    })
    it('and a link stays a link, showing nothing', async () => {
      const { left, lines } = await withOne({ Subtype: 'Link', Border: [0, 0, 9], A: { S: 'URI', URI: PDFString.of('https://example.com/') } })
      expect(lines).toHaveLength(3)
      expect(left).toHaveLength(1)
      expect(left[0].has(name('AP'))).toBe(false)
      expect(String(left[0].get(name('Border')))).toBe('[ 0 0 0 ]')
      expect(String(left[0].lookup(name('A')))).toContain('https://example.com/')
    })
  })

  it('says what it is, in any script', async () => {
    const { pdf } = await write(await source(), [{ ...stamp, says: 'Zoë 署名' }])
    expect(drawnOn((await read(pdf)).getPage(0)).lines.at(-1)).toContain('/ActualText <FEFF005A006F00EB00207F72540D>')
  })
})

describe('form fields', () => {
  const field = { called: 'Date', size: 12, ink: '#ff0000' }
  const added = async (pdf: Uint8Array) => {
    const doc = await read(pdf)
    return { doc, fields: doc.catalog.getAcroForm()!.getAllFields().map(([{ dict }]) => dict) }
  }

  it('hold the text in place of the page, and show the same picture until it is changed', async () => {
    const { pdf } = await write(await source(), [stamp, { ...stamp, y: 200, says: 'दिसंबर', field }, { ...stamp, y: 300, rotation: 90, field }])
    const { doc, fields } = await added(pdf)
    expect(drawnOn(doc.getPage(0)).lines).toHaveLength(2) // its own content, and the one that isn't a field
    expect(doc.getForm().getFields().map((one) => one.getName())).toEqual(['Date 1', 'Date 2'])
    expect(doc.getForm().getTextField('Date 1').getText()).toBe('दिसंबर')
    expect(fields[0].lookup(name('Rect'), PDFArray).asRectangle()).toEqual({ x: 100, y: 552, width: 200, height: 40 })
    expect(fields.map((one) => String(one.lookup(name('MK'), PDFDict).get(name('R'))))).toEqual(['0', '270'])
    const looks = fields.map((one) => decoded(one.lookup(name('AP'), PDFDict).lookup(name('N'))))
    expect(looks).toEqual(['q 200 0 0 40 0 0 cm /Picture Do Q', 'q 0 -40 200 0 0 40 cm /Picture Do Q'])
    const [, font] = fields[0].lookup(name('DA'), PDFString).asString().match(/^\/(\S+) 12 Tf 1 0 0 rg$/)!
    const fonts = doc.catalog.getAcroForm()!.dict.lookup(name('DR'), PDFDict).lookup(name('Font'), PDFDict)
    expect(String(fonts.lookup(name(font), PDFDict).get(name('BaseFont')))).toBe('/Helvetica')
  })

  it('take new lines where the text has several, and only there', async () => {
    const { pdf } = await write(await source(), [{ ...stamp, says: 'one\ntwo', field }, { ...stamp, y: 300, field }])
    const { doc } = await added(pdf)
    const texts = [1, 2].map((n) => doc.getForm().getTextField(`Date ${n}`))
    expect(texts.map((one) => one.isMultiline())).toEqual([true, false])
    expect(texts[0].getText()).toBe('one\ntwo')
  })

  it('become part of the page where something placed later covers them, even by way of another', async () => {
    const at = (x: number, y: number, more = {}) => ({ ...stamp, x, y, w: 100, h: 40, ...more })
    // The first is under the second, which is under the third. The fourth only touches the third, and the last is over it.
    const { pdf } = await write(await source(), [at(0, 0, { field }), at(80, 0, { field }), at(160, 0), at(260, 0, { field }), at(200, 20, { field })])
    const { doc, fields } = await added(pdf)
    const placed = drawnOn(doc.getPage(0)).lines.slice(1).map((line) => line.match(/ q 100 0 0 40 (\d+) /)![1])
    expect(placed).toEqual(['0', '80', '160'])
    expect(fields.map((one) => one.lookup(name('Rect'), PDFArray).asRectangle().x)).toEqual([260, 200])
  })

  it('go into a form that is broken in ways readers put up with', async () => {
    const forms = [3, { Fields: 3 }, { Fields: [null, 3, { T: 3 }, { T: PDFString.of('Date 1') }] }]
    for (const form of forms) {
      const pdf = await source(({ context, catalog }) => {
        const missing = context.nextRef()
        catalog.set(name('AcroForm'), context.obj(form as never))
        if (typeof form === 'object' && Array.isArray(form.Fields)) catalog.lookup(name('AcroForm'), PDFDict).lookup(name('Fields'), PDFArray).push(missing)
      })
      const doc = await read((await write(pdf, [{ ...stamp, field }])).pdf)
      const held = doc.catalog.lookup(name('AcroForm'), PDFDict).lookup(name('Fields'), PDFArray)
      const last = held.lookup(held.size() - 1, PDFDict)
      expect(last.lookup(name('T'), PDFString).asString()).toBe(form === forms[2] ? 'Date 2' : 'Date 1')
    }
  })

  it('go beside those the source has, each on its own page only', async () => {
    const pdf = await source((doc, page) => {
      const { context, catalog } = doc
      const own = context.register(context.obj({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of('Date 1'), Rect: [0, 0, 9, 9] }))
      catalog.set(name('AcroForm'), context.obj({ Fields: [own], DR: 3 }))
      const shared = context.register(context.obj([own]))
      page.node.set(name('Annots'), shared)
      doc.addPage([612, 792]).node.set(name('Annots'), shared)
    })
    const { doc, fields } = await added((await write(pdf, [{ ...stamp, field }], [letter, letter])).pdf)
    expect(fields.map((one) => one.lookup(name('T'), PDFString).asString())).toEqual(['Date 1', 'Date 2'])
    expect(doc.getPages().map(({ node }) => node.Annots()!.size())).toEqual([2, 1])
  })
})

describe('attached files', () => {
  const attach = (doc: PDFDocument, page: PDFPage) => {
    const { context, catalog } = doc
    const stream = (text: string) => context.register(context.stream(text))
    const file = (F: string, EF: object, more = {}) => context.register(context.obj({ Type: 'Filespec', F: PDFString.of(F), EF, ...more } as never))
    const plain = file('old.txt', { F: stream('ATTACHED1') }, { UF: PDFHexString.fromText('Zahlen \u202Efdp.exe') })
    const both = file('', { F: stream('ATTACHED2'), Unix: stream('ATTACHED3') })
    catalog.set(name('Names'), context.obj({ EmbeddedFiles: { Names: [PDFString.of('a'), plain, PDFString.of('b'), both] } }))
    catalog.set(name('Collection'), context.obj({ View: 'D' }))
    const pin = { Type: 'Annot', Subtype: 'FileAttachment', FS: file('pinned.csv', { F: stream('ATTACHED4') }) }
    const film = { Type: 'Annot', Subtype: 'RichMedia', Rect: [0, 0, 9, 9], FS: file('film.swf', { F: stream('ATTACHED5') }) }
    page.node.set(name('Annots'), context.obj([{ ...pin, Rect: [500, 10, 520, 30] }, film] as never))
  }

  it('are named, every one that would be kept, without what makes a name read as another', async () => {
    const { files } = await readOne(await source(attach))
    expect(files.toSorted()).toEqual(['Zahlen \ufffdfdp.exe (also named old.txt)', 'a file without a name', 'a file without a name', 'pinned.csv'])
  })

  it('keep their whole names, spaces and all, unless no device could take them', async () => {
    const names = [' report.pdf', 'report.pdf', '😀'.repeat(200), '😀'.repeat(256)]
    const pdf = await source(({ context }) => {
      for (const called of names) {
        const EF = { F: context.register(context.stream('ATTACHED')) }
        context.register(context.obj({ Type: 'Filespec', UF: PDFHexString.fromText(called), EF }))
      }
      const held = context.enumerateIndirectObjects().filter(([, object]) => object instanceof PDFDict && object.has(name('EF')))
      context.lookup(context.trailerInfo.Root, PDFDict).set(name('AF'), context.obj(held.map(([ref]) => ref)))
    })
    const { files } = await readOne(pdf)
    expect(files.toSorted()).toEqual([...names.slice(0, 3), `${'😀'.repeat(200)}… (256 characters)`].toSorted())
  })

  it('are left out unless they are asked for, and then the pages still open first', async () => {
    const pdf = await source(attach)
    const without = await write(pdf)
    expect(without.removed.toSorted()).toEqual(['files', 'media', 'portfolio'])
    expect(latin1(without.pdf)).not.toContain('ATTACHED')
    const kept = await writePdf({ sources: [{ pdf }], pages: [letter], pictures: [png], stamps: [stamp], keepFiles: true })
    expect(kept.removed.toSorted()).toEqual(['media', 'portfolio'])
    expect((await readOne(pdf)).removes.toSorted()).toEqual(['media', 'portfolio']) // said before finishing, whatever is chosen
    expect([...new Set(latin1(kept.pdf).match(/ATTACHED\d/g))].toSorted()).toEqual(['ATTACHED1', 'ATTACHED2', 'ATTACHED3', 'ATTACHED4'])
    expect(latin1(kept.pdf)).not.toContain('/Collection')
    expect((await readOne(kept.pdf)).files).toHaveLength(4)
  })

  it('are kept without anything that opens one in place of the pages', async () => {
    const pdf = await source((doc, page) => {
      attach(doc, page)
      const { context, catalog } = doc
      const open = { S: 'GoToE', T: { R: 'C', N: PDFString.of('a') }, D: [0, 'Fit'] }
      catalog.set(name('OpenAction'), context.obj(open as never))
      page.node.set(name('Annots'), context.obj([{ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 9, 9], A: context.register(context.obj(open as never)) }] as never))
    })
    const kept = await writePdf({ sources: [{ pdf }], pages: [letter], pictures: [png], stamps: [stamp], keepFiles: true })
    expect(kept.removed.toSorted()).toEqual(['actions', 'portfolio'])
    expect(latin1(kept.pdf)).not.toContain('GoToE')
    expect((await readOne(pdf)).removes.toSorted()).toEqual(['actions', 'portfolio']) // said before finishing, so it has to go without them too
    const without = await writePdf({ sources: [{ pdf }], pages: [letter], pictures: [png], stamps: [stamp] })
    expect(without.removed).toContain('actions')
    expect(latin1(without.pdf)).not.toContain('GoToE')
    expect(latin1(kept.pdf)).toContain('ATTACHED1')
  })

  it('are not said to be gone while the document still lists them', async () => {
    const pdf = await source((doc, page) => {
      const { context, catalog } = doc
      const file = context.register(context.obj({ Type: 'Filespec', F: PDFString.of('a'), EF: { F: context.register(context.stream('ATTACHED')) } }))
      catalog.set(name('Names'), context.obj({ EmbeddedFiles: { Names: [PDFString.of('a'), file] } }))
      page.node.set(name('Annots'), context.obj([{ Type: 'Annot', Subtype: 'FileAttachment', FS: file, Rect: [150, 710, 170, 730] }] as never))
    })
    const kept = await writePdf({ sources: [{ pdf }], pages: [letter], pictures: [png], stamps: [stamp], keepFiles: true })
    expect(kept.removed).toEqual([])
    expect((await readOne(kept.pdf)).files).toEqual(['a'])
    expect((await read(kept.pdf)).getPage(0).node.Annots()!.size()).toBe(0)
  })

  it('say so when one goes because its pin is where something was placed', async () => {
    const over = { ...stamp, x: 480, y: 750 }
    const { pdf, removed } = await writePdf({ sources: [{ pdf: await source(attach) }], pages: [letter], pictures: [png], stamps: [over], keepFiles: true })
    expect(removed.toSorted()).toEqual(['covered-files', 'media', 'portfolio'])
    expect(latin1(pdf)).not.toContain('ATTACHED4')
  })

  it('are not seen in a font that is named like them', async () => {
    const pdf = await source(({ context }, page) => {
      const font = { Type: 'Font', Subtype: 'Type0', ToUnicode: context.register(context.stream('x')) }
      page.node.set(name('Resources'), context.obj({ Font: { EF: font } }))
    })
    expect((await readOne(pdf)).files).toEqual([])
  })
})

describe('what is left out', () => {
  const active = (S: string) => ({ Type: 'Action', S, JS: PDFString.of('SECRET') })

  it('takes out everything that runs, and keeps links', async () => {
    const pdf = await source((doc, page) => {
      const { context, catalog } = doc
      catalog.set(name('OpenAction'), context.obj(active('JavaScript')))
      catalog.set(name('Names'), context.obj({ JavaScript: { Names: [PDFString.of('a'), context.register(context.obj(active('JavaScript')))] } }))
      page.node.set(name('AA'), context.obj({ O: active('Launch') }))
      const link = (A: object) => ({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 9, 9], A })
      const chained = { S: 'URI', URI: PDFString.of('https://example.com/kept'), Next: [active('SubmitForm'), active('ImportData')] }
      page.node.set(name('Annots'), context.obj([link(chained), link(active('Launch')), link(active('Rendition'))] as never))
    })
    const { pdf: out, removed } = await write(pdf)
    expect(removed.toSorted()).toEqual(['actions', 'media', 'scripts'])
    const text = latin1(out)
    expect(text).not.toMatch(/SECRET|JavaScript|Launch|SubmitForm|ImportData|Rendition|\/AA/)
    expect(text).toContain('https://example.com/kept')
  })

  it('takes out XFA, media, attached files and old signatures, and their bytes with them', async () => {
    const pdf = await source((doc, page) => {
      const { context, catalog } = doc
      const file = () => context.register(context.obj({ Type: 'Filespec', EF: { F: context.register(context.stream('ATTACHED')) } }))
      const sig = context.register(context.obj({ Type: 'Sig', Contents: PDFString.of('OLDSIG') }))
      const field = context.register(context.obj({ FT: 'Sig', T: PDFString.of('Signature1'), V: sig }))
      catalog.set(name('AcroForm'), context.obj({ Fields: [field], XFA: context.register(context.stream('XFADATA')) }))
      catalog.set(name('Names'), context.obj({ EmbeddedFiles: { Names: [PDFString.of('a'), file()] } }))
      catalog.set(name('AF'), context.obj([file()]))
      catalog.set(name('Perms'), context.obj({ DocMDP: sig }))
      const annotation = (Subtype: string) => context.register(context.obj({ Type: 'Annot', Subtype, Rect: [0, 0, 9, 9], FS: file(), T: PDFString.of('GONE') }))
      page.node.set(name('Annots'), context.obj(['RichMedia', '3D', 'Screen', 'Movie', 'Sound', 'FileAttachment', 'Text'].map(annotation)))
    })
    expect(latin1(pdf)).toContain('ATTACHED') // it was there to be taken out
    const { pdf: out, removed } = await write(pdf)
    expect(removed.toSorted()).toEqual(['files', 'media', 'signatures', 'xfa'])
    expect(latin1(out)).not.toMatch(/ATTACHED|OLDSIG|XFADATA|DocMDP|EmbeddedFiles|RichMedia|FileAttachment/)
    expect((await read(out)).getPage(0).node.Annots()!.size()).toBe(1)
  })

  it('finds a file a link leads to, and a signature whose field says what it is further up', async () => {
    const pdf = await source(({ context, catalog }, page) => {
      const embedded = () => ({ F: context.register(context.stream('ATTACHED')) })
      const F = { Type: 'Filespec', EF: embedded(), RF: { F: [PDFString.of('b'), context.register(context.stream('RELATED'))] } }
      page.node.set(name('Annots'), context.obj([{ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 9, 9], A: { S: 'GoToE', F } }] as never))
      const V = context.register(context.obj({ Contents: PDFString.of('OLDSIG') }))
      const kid = context.register(context.obj({ T: PDFString.of('kid'), V }))
      const parent = context.register(context.obj({ FT: 'Sig', T: PDFString.of('parent'), Kids: [kid] }))
      catalog.set(name('AcroForm'), context.obj({ Fields: [parent] }))
    })
    const { pdf: out, removed } = await write(pdf)
    expect(removed.toSorted()).toEqual(['actions', 'files', 'signatures'])
    expect(latin1(out)).not.toMatch(/ATTACHED|RELATED|OLDSIG/)
  })

  it('leaves fonts and states that happen to be named like what it takes out', async () => {
    const pdf = await source(({ context }, page) => {
      const font = { Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' }
      const state = { Type: 'ExtGState', SMask: { S: 'Luminosity' } }
      page.node.set(name('Resources'), context.obj({ Font: { AA: font, EF: font, V: font, XFA: font }, ExtGState: { AA: state } }))
    })
    const { pdf: out, removed } = await write(pdf)
    expect(removed).toEqual([])
    const resources = drawnOn((await read(out)).getPage(0)).own.dict.lookup(name('Resources'), PDFDict)
    expect(resources.lookup(name('Font'), PDFDict).keys().map(String)).toEqual(['/AA', '/EF', '/V', '/XFA'])
    expect(resources.lookup(name('ExtGState'), PDFDict).keys().map(String)).toEqual(['/AA'])
  })

  it('takes names that every object has for what they are: names', async () => {
    const pdf = await source(({ context }, page) => {
      const annotation = { Type: 'Annot', Subtype: 'constructor', Rect: [0, 0, 9, 9], A: { S: 'toString' } }
      page.node.set(name('Annots'), context.obj([annotation] as never))
    })
    const written = await write(pdf)
    expect(written.removed).toEqual([])
    expect(structuredClone(written).removed).toEqual([]) // or it could not leave the worker
  })

  it('reports nothing for a plain PDF', async () => {
    expect((await write(await source())).removed).toEqual([])
  })
})

describe('reading a PDF', () => {
  /** Puts something no reader can make sense of where the PDF says GARBLED. */
  const garbled = async (reached: boolean) => {
    const pdf = await source(({ context, catalog }) => {
      const ref = context.register(PDFString.of('GARBLED'))
      if (reached) catalog.set(name('OpenAction'), ref)
    })
    return new Uint8Array(Buffer.from(latin1(pdf).replace('(GARBLED)', '<</S /JavaScript /JS (SECRET) ?'), 'latin1'))
  }
  it('refuses one that uses something it cannot read, which would be passed on unchecked', async () => {
    await expect(readOne(await garbled(true))).rejects.toThrow('cannot be read')
  })
  it('leaves out something unreadable that nothing uses', async () => {
    const { pdf } = await readOne(await garbled(false))
    expect(latin1(pdf)).not.toMatch(/SECRET|JavaScript/)
  })
  it('opens one that only limits what may be done with it, without asking', async () => {
    const doc = await PDFDocument.create()
    doc.addPage([612, 792])
    doc.encrypt({ ownerPassword: 'owner', userPassword: '' })
    const locked = await doc.save()
    expect(latin1(locked)).toContain('/Encrypt')
    expect(latin1((await readOne(locked)).pdf)).not.toContain('/Encrypt')
  })
  it('refuses a picture too large to show, which would be missing on screen and there in the copy', async () => {
    const withPicture = (Width: number) =>
      source(({ context }, page) => {
        const Subtype = context.register(name('Image'))
        const picture = context.stream('', { Type: 'XObject', Subtype, Width, Height: context.register(context.obj(8192)) } as never)
        page.node.set(name('Resources'), context.obj({ XObject: { a: context.register(picture) } }))
      })
    await expect(readOne(await withPicture(8193))).rejects.toThrow(PictureTooLarge)
    expect((await readOne(await withPicture(8192))).removes).toEqual([])
  })
  it('says whether its form has each reader draw the fields', async () => {
    const form = (NeedAppearances: boolean) => source(({ context, catalog }) => catalog.set(name('AcroForm'), context.obj({ Fields: [], NeedAppearances })))
    expect((await readOne(await form(true))).redraws).toBe(true)
    expect((await readOne(await form(false))).redraws).toBe(false)
  })
  it('says whether it is signed', async () => {
    const signed = await source(({ context, catalog }) => {
      const V = context.register(context.obj({ Type: 'Sig', Contents: PDFHexString.of('00') }))
      catalog.set(name('AcroForm'), context.obj({ Fields: [context.register(context.obj({ FT: 'Sig', V }))] }))
    })
    expect((await readOne(signed)).removes).toEqual(['signatures'])
    expect((await readOne(await source())).removes).toEqual([])
  })
})

describe('the writer', () => {
  it('always answers, and tells a password from anything else', async () => {
    const said: unknown[] = []
    let ask: (event: { data: unknown }) => Promise<void> = async () => {}
    vi.stubGlobal('self', { addEventListener: (_: string, listen: typeof ask) => (ask = listen), postMessage: (answer: unknown) => said.push(answer) })
    try {
      await import('../src/lib/writer/worker')
      const locked = readFileSync(path.join(repoRoot, 'test', 'fixtures', 'encrypted', 'aes-256.pdf'))
      await ask({ data: { read: [{ pdf: locked }] } })
      await ask({ data: { read: [{ pdf: locked, password: 'not it' }] } })
      await ask({ data: { read: [{ pdf: new Uint8Array(9) }] } })
      await ask({ data: { read: [{ pdf: locked, password: 'openink-user' }] } })
      expect(said).toEqual([{ failed: 'password', source: 0 }, { failed: 'password', source: 0 }, { failed: 'unreadable' }, { pdf: expect.any(Uint8Array), removes: [], files: [], redraws: false, form: { pages: [], buttons: new Map(), tips: new Map() } }])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('the finished file', () => {
  it('is in the one form that can be signed', async () => {
    const { pdf } = await write(await source())
    expect(Buffer.compare(await normalizePdf(pdf), pdf)).toBe(0)
  })
  it('refuses a file whose pages are not those that were shown', async () => {
    await expect(write(await source(), [stamp], [letter, letter])).rejects.toThrow('different pages')
  })
  it.each(['rc4-128', 'aes-128', 'aes-256'])('has no password when the source had one (%s)', async (kind) => {
    const locked = readFileSync(path.join(repoRoot, 'test/fixtures/encrypted', `${kind}.pdf`))
    const { pdf } = await writePdf({ sources: [{ pdf: locked, password: 'openink-user' }], pages: [letter], pictures: [png], stamps: [stamp] })
    expect(latin1(pdf)).not.toContain('/Encrypt')
    expect((await read(pdf)).getPageCount()).toBe(1)
  })
})

describe('waiting for something', () => {
  const never = new Promise<string>(() => {})
  it('ends when it is called off, though what it waits for never settles', async () => {
    const control = new AbortController()
    const waiting = until(control.signal, never)
    control.abort(new Error('called off'))
    await expect(waiting).rejects.toThrow('called off')
    const listen = vi.spyOn(control.signal, 'addEventListener')
    await expect(until(control.signal, never)).rejects.toThrow('called off')
    expect(listen).not.toHaveBeenCalled() // or it would stay for good
  })
  it('finishing stops when it is called off or takes too long, even while a page never loads', async () => {
    vi.stubGlobal('document', { fonts: { load: async () => [] } })
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const getPage = vi.fn(() => never)
    const start = (signal: AbortSignal) => {
      const doc = { getPage } as unknown as PDFDocumentProxy
      const pages = [{ pageId: 'a', sourceId: 's', sourceIndex: 0 }] as never
      return finish({ doc, sources: [{ id: 's', pdf: new Uint8Array(), pageCount: 1 }], pages, items: [], pictures: [], fields: [], values: new Map(), signer: '', sessionId: new Uint8Array(16), flatten: true, keepFiles: false, signal })
    }
    try {
      const control = new AbortController()
      const called = start(control.signal)
      await vi.waitFor(() => expect(getPage).toHaveBeenCalled())
      control.abort(new Error('called off'))
      await expect(called).rejects.toThrow('called off')

      timeout.mockReturnValue(AbortSignal.abort(new Error('too long')))
      await expect(start(new AbortController().signal)).rejects.toThrow('too long')
      expect(timeout).toHaveBeenCalledWith(120_000)
    } finally {
      timeout.mockRestore()
      vi.unstubAllGlobals()
    }
  })
  it('gives what came, or why it did not', async () => {
    const { signal } = new AbortController()
    await expect(until(signal, Promise.resolve('here'))).resolves.toBe('here')
    await expect(until(signal, Promise.reject(new Error('broken')))).rejects.toThrow('broken')
  })
})
