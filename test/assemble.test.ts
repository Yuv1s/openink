import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString, decodePDFRawStream, type PDFObject, type PDFTextField } from '@cantoo/pdf-lib'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { describe, expect, it } from 'vitest'
import { assemble, type Part } from '../src/lib/export/assemble'
import { readPdf } from '../src/lib/export/write'
import { normalizePdf } from '../src/lib/sign'

const name = PDFName.of
const CONTRACTS = 'test/fixtures/contracts'
const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1')
const read = (pdf: Uint8Array) => PDFDocument.load(pdf, { updateMetadata: false })
const pages = (...all: (number | Part)[]) => all.map((part): Part => (typeof part === 'number' ? { index: part, turn: 0 } : part))

/** Pages that say "Page 1" and so on, of different heights. */
async function source(count: number, build: (doc: PDFDocument) => void = () => {}) {
  const doc = await PDFDocument.create()
  for (let n = 1; n <= count; n++) {
    const page = doc.addPage([600, 700 + n])
    page.node.set(name('Contents'), doc.context.register(doc.context.stream(`BT (Page ${n}) Tj ET`)))
  }
  build(doc)
  return normalizePdf(await doc.save({ useObjectStreams: false }))
}

/** Everything a file says, with its streams unpacked and its text decoded. */
async function saysIn(pdf: Uint8Array) {
  const { context } = await read(pdf)
  const said: string[] = []
  const visit = (object: PDFObject) => {
    if (object instanceof PDFString || object instanceof PDFHexString || object instanceof PDFName) said.push(object.decodeText())
    else if (object instanceof PDFArray) object.asArray().forEach(visit)
    else if (object instanceof PDFDict) object.entries().flat().forEach(visit)
    else if (object instanceof PDFStream) {
      visit(object.dict)
      said.push(latin1(object instanceof PDFRawStream ? decodePDFRawStream(object).decode() : object.getContents()))
    }
  }
  for (const [, object] of context.enumerateIndirectObjects()) visit(object)
  return said.join('\n')
}

const shown = async (pdf: Uint8Array) =>
  (await read(pdf)).getPages().map((page) => {
    const contents = page.node.Contents()
    const text = contents instanceof PDFRawStream ? latin1(decodePDFRawStream(contents).decode()) : ''
    return [text.match(/\((.*)\)/)?.[1] ?? '', page.getHeight(), page.getRotation().angle]
  })

/** What pdf.js draws on each page, and where its text is. */
async function drawnIn(pdf: Uint8Array) {
  const task = getDocument({ data: pdf.slice(), verbosity: 0 })
  const doc = await task.promise
  const all = []
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n)
    const text = (await page.getTextContent()).items.map((item) => ('str' in item ? [item.str, item.transform, item.width] : []))
    all.push({ does: Array.from((await page.getOperatorList()).fnArray), text, view: page.view, turn: page.rotate })
  }
  await task.destroy()
  return all
}

describe('putting a document together', () => {
  it('gives back the same bytes when nothing changed', async () => {
    const pdf = await source(3)
    expect(await assemble(pdf, pages(0, 1, 2))).toBe(pdf)
  })

  it('reorders, turns and leaves out pages, and adds empty ones, the same way each time', async () => {
    const pdf = await source(3, (doc) => doc.getPages()[2].node.set(name('Rotate'), PDFNumber.of(270)))
    const parts = pages({ index: 2, turn: 180 }, { width: 300, height: 400, turn: 90 }, 0)
    const made = await assemble(pdf, parts)
    expect(await shown(made)).toEqual([['Page 3', 703, 90], ['', 400, 90], ['Page 1', 701, 0]])
    expect(await assemble(pdf, parts)).toEqual(made)
    expect(await normalizePdf(made)).toEqual(made)
  })

  it('keeps what a page takes from the branch of the tree it was on', async () => {
    const pdf = await source(2, (doc) => {
      const [{ node }] = doc.getPages()
      const above = node.Parent()!
      for (const [key, value] of [['MediaBox', [0, 0, 50, 60]], ['Rotate', 90], ['Resources', { Font: { F1: { Type: 'Font' } } }]] as const) {
        above.set(name(key), doc.context.obj(value as never))
        node.delete(name(key))
      }
    })
    const [, page] = (await read(await assemble(pdf, pages(1, 0)))).getPages()
    expect([page.getSize(), page.getRotation().angle]).toEqual([{ width: 50, height: 60 }, 90])
    expect(page.node.Resources()!.has(name('Font'))).toBe(true)
  })

  it('turns one of the places of a page that the file lists twice', async () => {
    const pdf = await source(1, (doc) => {
      const [{ node, ref }] = doc.getPages()
      node.Parent()!.set(name('Kids'), doc.context.obj([ref, ref]))
      node.Parent()!.set(name('Count'), PDFNumber.of(2))
    })
    expect(await shown(await assemble(pdf, pages(0, { index: 1, turn: 90 })))).toEqual([['Page 1', 701, 0], ['Page 1', 701, 90]])
    expect(await shown(await assemble(pdf, pages(1)))).toEqual([['Page 1', 701, 0]])
  })

  it('keeps bookmarks, tags and fields when no page is left out', async () => {
    const pdf = await source(2, (doc) => {
      const { context, catalog } = doc
      catalog.set(name('Outlines'), context.register(context.obj({ Title: PDFString.of('Bookmark') })))
      catalog.set(name('StructTreeRoot'), context.register(context.obj({ Type: 'StructTreeRoot', Alt: PDFString.of('Tag') })))
      catalog.set(name('PageLabels'), context.obj({ Nums: [0, { P: PDFString.of('Label') }] }))
      doc.getForm().createTextField('Field').addToPage(doc.getPages()[0])
    })
    const said = await saysIn(await assemble(pdf, pages(1, 0)))
    for (const kept of ['Bookmark', 'Tag', 'Field']) expect(said).toContain(kept)
    expect(said).not.toContain('Label') // it goes by position
    expect(await saysIn(await assemble(pdf, pages(0, { index: 1, turn: 90 })))).toContain('Label')
  })
})

describe('leaving out a page', () => {
  // SECRET is in every place that can still lead to a page, or repeat what was on it, once it is out of the page tree.
  const full = () =>
    source(3, (doc) => {
      const { context, catalog } = doc
      const [first, second, third] = doc.getPages()
      const text = (value: string) => PDFHexString.fromText(value)
      const form = (content: string, more = {}) => context.register(context.stream(content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9], ...more }))
      const secret = (more = {}) => form('(SECRET) Tj', more)

      // One list of resources for every page, with another in a form and in a pattern.
      const resources = context.obj({})
      const shared = context.register(resources)
      const layer = context.register(context.obj({ Type: 'OCG', Name: text('KEPT layer') }))
      const secretLayer = context.register(context.obj({ Type: 'OCG', Name: text('SECRET layer') }))
      const entries = context.obj({
        XObject: {
          Scan: secret(),
          Own: form('/Inner Do', { Resources: shared, PieceInfo: { App: { Private: text('SECRET') } } }),
          Inner: form('(KEPT inner) Tj'),
          Bare: form('/In#6eer2 Do'), // no resources of its own, and a name written another way
          Inner2: form('(KEPT inner 2) Tj'),
          Masked: form('(KEPT mask) Tj'),
        },
        ExtGState: { State: { SMask: { S: 'Alpha', G: form('/Masked Do') } } },
        Pattern: { Tiles: context.register(context.stream('(KEPT tiles) Tj', { PatternType: 1, Resources: shared })) },
        Font: { Letters: context.register(context.obj({ Type: 'Font', Subtype: 'Type3', Resources: shared, CharProcs: { a: context.register(context.stream('(KEPT letter) Tj')) } })),
          Here: { Type: 'Font', Subtype: 'Type3', Resources: shared, CharProcs: { a: context.register(context.stream('(KEPT letter here) Tj')) } } },
        ColorSpace: { DefaultRGB: ['CalRGB', { KEPTspace: 1 }] },
        Properties: { Layer: layer, Hidden: secretLayer, Said: { ActualText: text('SECRET') } },
      })
      for (const [key, value] of entries.entries()) resources.set(key, value)
      for (const { node } of [first, second, third]) node.set(name('Resources'), shared)
      const draw = '/OC /Layer BDC EMC /Own Do /Bare Do /State gs /Pattern cs /Tiles scn BT /Letters 9 Tf /Here 9 Tf (KEPT page) Tj ET'
      first.node.set(name('Contents'), context.obj([context.register(context.stream(draw))]))
      second.node.set(name('Contents'), context.register(context.stream('/OC /Hidden BDC EMC /Scan Do (SECRET) Tj')))
      catalog.set(name('OCProperties'), context.obj({
        OCGs: [layer, secretLayer],
        D: { OFF: [secretLayer], ON: [layer], Order: [text('SECRET'), [layer, secretLayer]], AS: [{ Event: 'View', Category: ['View'], OCGs: [layer, secretLayer] }] },
      }))

      // Form fields: on the page, on both, on none, and one that is only reached from its part.
      const widget = (page: typeof first, more: object) => {
        const ref = context.register(context.obj({ Type: 'Annot', Subtype: 'Widget', Rect: [0, 0, 9, 9], P: page.ref, ...more } as never))
        page.node.addAnnot(ref)
        return ref
      }
      const both = context.nextRef()
      context.assign(both, context.obj({
        FT: 'Tx', T: text('both'), V: text('KEPT value'),
        Kids: [widget(first, { Parent: both }), widget(second, { Parent: both, AP: { N: secret() } })],
      }))
      const alone = context.nextRef()
      context.assign(alone, context.obj({ T: text('SECRET alone'), V: text('SECRET'), Kids: [widget(second, { Parent: alone })] }))
      const unlisted = context.nextRef()
      context.assign(unlisted, context.obj({ T: text('unlisted'), Kids: [widget(first, { Parent: unlisted }), widget(second, { Parent: unlisted, TU: text('SECRET') })] }))
      const whole = widget(second, { FT: 'Tx', T: text('SECRET whole'), V: text('SECRET') })
      const nowhere = context.register(context.obj({ FT: 'Tx', T: text('SECRET nowhere'), V: text('SECRET') }))
      catalog.set(name('AcroForm'), context.obj({ Fields: [both, alone, whole, nowhere], CO: [whole], DR: resources.clone(context), DA: text('/Letters 9 Tf') }))

      // Links and what they do, by page and by name.
      const link = (more: object) => first.node.addAnnot(context.register(context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 9, 9], ...more } as never)))
      link({ Dest: [second.ref, 'Fit'], Contents: text('KEPT link 1') })
      link({ Dest: text('SECRET chapter'), Contents: text('KEPT link 2') })
      link({ A: { S: 'GoTo', D: text('chapter'), SD: [context.register(context.obj({ Alt: text('SECRET') }))], Next: { S: 'GoTo', D: [second.ref, 'Fit'] } }, Contents: text('KEPT link 3') })
      link({ A: { S: 'ResetForm', Fields: [whole] }, Contents: text('KEPT link 4') })
      link({ A: { S: 'URI', URI: PDFString.of('https://example.com/KEPT') } })
      link({ Dest: 'Old', Contents: text('KEPT link 5') })
      const note = context.nextRef()
      const popup = context.register(context.obj({ Type: 'Annot', Subtype: 'Popup', Rect: [0, 0, 9, 9], Parent: note, P: second.ref }))
      context.assign(note, context.obj({ Type: 'Annot', Subtype: 'Text', Rect: [0, 0, 9, 9], Contents: text('KEPT note'), Popup: popup }))
      first.node.addAnnot(note)
      second.node.addAnnot(context.register(context.obj({ Type: 'Annot', Subtype: 'Text', Rect: [0, 0, 9, 9], Contents: text('SECRET'), IRT: note })))
      catalog.set(name('Dests'), context.obj({ Old: [third.ref, 'Fit'], SECRETold: [second.ref, 'Fit'] }))
      catalog.set(name('Names'), context.obj({
        Dests: { Kids: [context.register(context.obj({ Names: [text('SECRET chapter'), [second.ref, 'Fit'], text('chapter'), { D: [third.ref, 'Fit'] }] }))] },
        Pages: { Names: [text('SECRET'), second.ref] },
      }))

      // Tags, bookmarks, threads, previews, and what an editing app left.
      const element = context.register(context.obj({ S: 'P', Pg: second.ref, K: 0, ActualText: text('SECRET'), Alt: text('SECRET') }))
      catalog.set(name('StructTreeRoot'), context.register(context.obj({ K: [element], ParentTree: { Nums: [0, [element]] }, IDTree: { Names: [text('SECRET'), element] } })))
      first.node.set(name('StructParents'), PDFNumber.of(0))
      catalog.set(name('Outlines'), context.register(context.obj({ First: { Title: text('SECRET'), Dest: [second.ref, 'Fit'] } })))
      const bead = context.register(context.obj({ P: second.ref, T: { I: { Title: text('SECRET') } } }))
      catalog.set(name('Threads'), context.obj([{ F: bead }]))
      catalog.set(name('Metadata'), context.register(context.stream('<xmp:Thumbnails>SECRET</xmp:Thumbnails>', { Type: 'Metadata', Subtype: 'XML' })))
      first.node.set(name('B'), context.obj([bead]))
      first.node.set(name('PieceInfo'), context.obj({ App: { Private: text('SECRET') } }))
      catalog.set(name('PieceInfo'), context.obj({ App: { Private: text('SECRET') } }))
      catalog.set(name('PageLabels'), context.obj({ Nums: [1, { P: text('SECRET') }] }))
      catalog.set(name('OpenAction'), context.obj([second.ref, 'Fit']))
    })

  it('leaves nothing of it in the file, and everything of the others', async () => {
    const pdf = await full()
    const before = await saysIn(pdf)
    expect(before.match(/SECRET/g)!.length).toBeGreaterThan(25)
    const made = await assemble(pdf, pages(0, 2))
    const said = await saysIn(made)
    expect(said.split('\n').filter((line) => line.includes('SECRET'))).toEqual([])
    const kept = (text: string) => [...new Set(text.match(/KEPT[ \w]*/g))].sort()
    expect(kept(said)).toEqual(kept(before))

    const doc = await read(made)
    const [first, third] = doc.getPages()
    const links = first.node.Annots()!.asArray().map((ref) => doc.context.lookup(ref, PDFDict)).filter((link) => link.lookup(name('Subtype')) === name('Link'))
    const goesTo = links.map((link) => {
      const place = link.lookup(name('Dest')) ?? link.lookupMaybe(name('A'), PDFDict)?.lookup(name('D'))
      return place instanceof PDFArray ? place.get(0) : undefined
    })
    expect(goesTo).toEqual([undefined, undefined, third.ref, undefined, undefined, third.ref])
    expect(doc.getForm().getFields().map((field) => field.getName())).toEqual(['both'])
  })

  it('does not give a number the page had to anything new', async () => {
    const pdf = await source(2)
    const last = (await read(pdf)).context.largestObjectNumber
    const made = await read(await assemble(pdf, pages(0)))
    expect(made.context.nextRef().objectNumber).toBeGreaterThan(last)
  })

  it('fails where it cannot tell what a page uses, as what it leaves behind might be of a deleted one', async () => {
    const pdf = await source(2, (doc) => {
      const broken = PDFRawStream.of(doc.context.obj({ Filter: 'FlateDecode' }), new Uint8Array([1, 2, 3, 4]))
      doc.getPages()[0].node.set(name('Contents'), doc.context.register(broken))
    })
    await expect(assemble(pdf, pages(0))).rejects.toThrow()
  })

  it('leaves the whole of the old pages out when only an empty one is left', async () => {
    const made = await assemble(await full(), pages({ width: 100, height: 200, turn: 0 }))
    expect(await saysIn(made)).not.toMatch(/SECRET|KEPT|\(Page/)
    expect(await shown(made)).toEqual([['', 200, 0]])
  })
})

describe('the test contracts', () => {
  const files = readdirSync(CONTRACTS).filter((file) => file.endsWith('.pdf'))
  it.each(files)('%s: a page draws the same once the others are left out, and moved', async (file) => {
    const pdf = await normalizePdf(new Uint8Array(readFileSync(path.join(CONTRACTS, file))))
    const before = await drawnIn(pdf)
    expect(before.length).toBeGreaterThan(0)
    const alone = before.map((_, at) => at)
    for (const at of alone) expect(await drawnIn(await assemble(pdf, pages(at)))).toEqual([before[at]])
    expect(await drawnIn(await assemble(pdf, pages(...alone.toReversed())))).toEqual(before.toReversed())
  })
})

describe('adding pages of another PDF', () => {
  const from = (source: number, ...all: (number | Part)[]) => pages(...all).map((part): Part => ('index' in part ? { ...part, from: source } : part))
  const together = async (parts: Part[], ...sources: Uint8Array[]) => (await readPdf(sources.map((pdf) => ({ pdf })), parts)).pdf
  const file = async (says: string, count: number, build?: (doc: PDFDocument) => void) =>
    source(count, (doc) => {
      for (const [at, page] of doc.getPages().entries()) page.node.set(name('Contents'), doc.context.register(doc.context.stream(`BT (${says} ${at + 1}) Tj ET`)))
      build?.(doc)
    })
  const field = (value: string, build: (field: PDFTextField) => void = () => {}) => (doc: PDFDocument) => {
    const text = doc.getForm().createTextField('Name')
    text.setText(value)
    text.addToPage(doc.getPages()[0], { x: 50, y: 60, width: 200, height: 20 })
    build(text)
  }

  it('puts them anywhere between the others, turned as asked, the same way each time', async () => {
    const [a, b, c] = [await file('A', 2), await file('B', 3), await file('C', 1)]
    const parts = [...from(1, { index: 2, turn: 90 }), ...pages(1, { width: 30, height: 40, turn: 0 }), ...from(2, 0), ...from(1, 0), ...pages(0)]
    const made = await together(parts, a, b, c)
    expect(await shown(made)).toEqual([['B 3', 703, 90], ['A 2', 702, 0], ['', 40, 0], ['C 1', 701, 0], ['B 1', 701, 0], ['A 1', 701, 0]])
    expect(await together(parts, a, b, c)).toEqual(made)
    expect(await normalizePdf(made)).toEqual(made)
  })

  it('works with none of the first PDF’s own pages left', async () => {
    const made = await together(from(1, 0, 1), await file('SECRET', 2), await file('B', 2))
    expect(await shown(made)).toEqual([['B 1', 701, 0], ['B 2', 702, 0]])
    expect(await saysIn(made)).not.toContain('SECRET')
  })

  const contracts = readdirSync(CONTRACTS).filter((entry) => entry.endsWith('.pdf'))
  it.each(contracts.map((contract, at) => [contract, contracts[(at + 1) % contracts.length]]))('draws the pages of %s and %s as they were', async (...both) => {
    const [one, other] = await Promise.all(both.map((contract) => normalizePdf(new Uint8Array(readFileSync(path.join(CONTRACTS, contract))))))
    const alone = [await drawnIn((await readPdf([{ pdf: one }])).pdf), await drawnIn((await readPdf([{ pdf: other }])).pdf)]
    const parts = [...pages(...alone[0].keys()), ...from(1, ...alone[1].keys())]
    expect(await drawnIn(await together(parts, one, other))).toEqual(alone.flat())
  })

  it('brings nothing but the pages: not what was left out, and nothing that is not on one', async () => {
    const added = await file('B', 2, (doc) => {
      const { context, catalog } = doc
      const text = (value: string) => PDFHexString.fromText(value)
      const [first, second] = doc.getPages()
      second.node.set(name('Contents'), context.register(context.stream('(SECRET page) Tj')))
      second.node.set(name('Parent'), first.node.get(name('Parent'))!)
      catalog.set(name('Outlines'), context.register(context.obj({ Title: text('SECRET bookmark') })))
      catalog.set(name('Names'), context.obj({ Dests: { Names: [text('SECRET name'), [second.ref, 'Fit']] } }))
      catalog.set(name('StructTreeRoot'), context.register(context.obj({ Type: 'StructTreeRoot', Alt: text('SECRET tag') })))
      first.node.set(name('Annots'), context.obj([{ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 9, 9], Dest: [second.ref, 'Fit'] }]))
      doc.setTitle('SECRET title')
    })
    const said = await saysIn(await together([...pages(0), ...from(1, 0)], await file('A', 1), added))
    expect(said).toContain('B 1')
    expect(said).not.toContain('SECRET')
  })

  it('shows and hides the layers of both as they were', async () => {
    const layered = (which: string, settings: (layers: Record<string, PDFRef>) => object) => (doc: PDFDocument) => {
      const { context, catalog } = doc
      const layer = (says: string) => context.register(context.obj({ Type: 'OCG', Name: PDFString.of(`${which} ${says}`) }))
      const layers = { on: layer('on'), off: layer('off') }
      catalog.set(name('OCProperties'), context.obj({ OCGs: [layers.on, layers.off], D: settings(layers) } as never))
      const [{ node }] = doc.getPages()
      node.set(name('Resources'), context.obj({ Properties: layers }))
      node.set(name('Contents'), context.register(context.stream('/OC /on BDC EMC /OC /off BDC EMC')))
    }
    const listsOff = ({ off }: Record<string, PDFRef>) => ({ OFF: [off] })
    const listsOn = ({ on }: Record<string, PDFRef>) => ({ BaseState: 'OFF', ON: [on] })
    const seen = async (pdf: Uint8Array) => {
      const task = getDocument({ data: pdf.slice(), verbosity: 0 })
      const config = await (await task.promise).getOptionalContentConfig()
      const all = [...config].map(([, layer]) => `${layer.name}: ${layer.visible}`).toSorted()
      await task.destroy()
      return all
    }
    const parts = [...pages(0), ...from(1, 0)]
    for (const [one, other] of [[listsOff, listsOff], [listsOff, listsOn], [listsOn, listsOff], [listsOn, listsOn]]) {
      const made = await together(parts, await file('A', 1, layered('A', one)), await file('B', 1, layered('B', other)))
      expect(await seen(made)).toEqual(['A off: false', 'A on: true', 'B off: false', 'B on: true'])
    }
    const alone = await together(parts, await file('A', 1), await file('B', 1, layered('B', listsOn)))
    expect(await seen(alone)).toEqual(['B off: false', 'B on: true'])
  })

  it('draws a filled-in field as part of the page, and keeps the first PDF’s own fields', async () => {
    const parts = [...pages(0), ...from(1, 0)]
    const sources = [{ pdf: await file('A', 1, field('Kept')) }, { pdf: await file('B', 1, field('Jane Doe')) }]
    const { pdf, removes } = await readPdf(sources, parts)
    expect(removes).toEqual([])
    expect(Buffer.from((await readPdf(sources, parts)).pdf).equals(pdf)).toBe(true) // what is shown is what is signed
    const [first, second] = (await read(pdf)).getPages()
    expect(first.node.Annots()!.size()).toBe(1)
    expect(second.node.Annots()?.size() ?? 0).toBe(0)
    const [, { text }] = await drawnIn(pdf)
    expect(text.map(([says]) => says)).toContain('Jane Doe')
    const at = text.find(([says]) => says === 'Jane Doe')![1] as number[]
    expect(at[4]).toBeGreaterThan(50)
    expect(at[5]).toBeGreaterThan(60)
    expect(at[5]).toBeLessThan(80)
  })

  it('says so when a filled-in field has no picture to draw', async () => {
    const bare = await read(await file('B', 1, field('Jane Doe')))
    bare.getForm().getTextField('Name').acroField.getWidgets()[0].dict.delete(name('AP'))
    const pdf = await bare.save({ updateFieldAppearances: false })
    const { removes } = await readPdf([{ pdf: await file('A', 1) }, { pdf }], [...pages(0), ...from(1, 0)])
    expect(removes).toContain('notes')
  })

  it('says which of them needs a password', async () => {
    const locked = await PDFDocument.create()
    locked.addPage()
    locked.encrypt({ userPassword: 'openink-user', ownerPassword: 'openink-owner' })
    const [a, b] = [await file('A', 1), await locked.save()]
    const parts = [...pages(0), ...from(1, 0)]
    for (const password of [undefined, 'wrong']) await expect(readPdf([{ pdf: a }, { pdf: b, password }], parts)).rejects.toMatchObject({ source: 1 })
    expect((await read((await readPdf([{ pdf: a }, { pdf: b, password: 'openink-user' }], parts)).pdf)).getPageCount()).toBe(2)
  })
})
