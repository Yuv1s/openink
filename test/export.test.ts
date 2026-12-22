import { readFileSync } from 'node:fs'
import path from 'node:path'
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFString, decodePDFRawStream, type PDFPage } from '@cantoo/pdf-lib'
import { encode as encodePng } from '@cantoo/pdf-lib/upng'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { describe, expect, it, vi } from 'vitest'
import { finish } from '../src/lib/export'
import { until } from '../src/lib/export/until'
import { writePdf, type Stamp } from '../src/lib/export/write'
import { normalizePdf } from '../src/lib/sign'
import { repoRoot } from './helpers/pdftools'

vi.mock('../src/lib/render/document', () => ({ workerScript: () => Promise.reject(new Error('Nothing here gets as far as writing')) }))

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
const write = (pdf: Uint8Array, stamps = [stamp], pages = [letter]) => writePdf({ source: pdf, pages, pictures: [png], stamps })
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

  it('says what it is, in any script', async () => {
    const { pdf } = await write(await source(), [{ ...stamp, says: 'Zoë 署名' }])
    expect(drawnOn((await read(pdf)).getPage(0)).lines.at(-1)).toContain('/ActualText <FEFF005A006F00EB00207F72540D>')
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
      const annotation = (Subtype: string) => context.register(context.obj({ Type: 'Annot', Subtype, FS: file(), T: PDFString.of('GONE') }))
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
    expect(removed.toSorted()).toEqual(['files', 'signatures'])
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

  it('reports nothing for a plain PDF', async () => {
    expect((await write(await source())).removed).toEqual([])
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
    const { pdf } = await writePdf({ source: locked, password: 'openink-user', pages: [letter], pictures: [png], stamps: [stamp] })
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
      return finish({ doc, source: new Uint8Array(), pages, items: [], pictures: [], signer: '', signal })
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
