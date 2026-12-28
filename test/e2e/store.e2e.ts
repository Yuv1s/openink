import { expect, test, type Page } from '@playwright/test'

const PDF = Array.from(new TextEncoder().encode('%PDF-1.7\n% a stand-in: the store keeps bytes, it never parses them\n'))

async function open(page: Page) {
  await page.goto('/store.html')
  await page.waitForFunction(() => 'store' in window)
}

const add = (page: Page, name: string, bytes = PDF, pages = 3) =>
  page.evaluate(([name, bytes, pages]) => window.store.addDocument(name, new Uint8Array(bytes), pages), [name, bytes, pages] as const)

test('keeps a document and its source, across a reload', async ({ page }) => {
  await open(page)
  const id = await add(page, 'Lease Agreement.PDF')
  await page.reload()
  await page.waitForFunction(() => 'store' in window)

  const document = await page.evaluate((id) => window.store.getDocument(id), id)
  expect(document).toMatchObject({ id, title: 'Lease Agreement', revision: 0, items: [], formValues: {} })
  const sources = await page.evaluate((id) => window.store.getSources(id), id)
  expect(sources).toHaveLength(1)
  expect(sources[0]).toMatchObject({ documentId: id, name: 'Lease Agreement.PDF', pageCount: 3 })
  // Pages point at the source in order, each with its own stable id (D10).
  expect(document!.pages.map((page) => 'sourceId' in page && [page.sourceId, page.sourceIndex, page.rotation])).toEqual([
    [sources[0].id, 0, 0],
    [sources[0].id, 1, 0],
    [sources[0].id, 2, 0],
  ])
  expect(new Set(document!.pages.map((page) => page.pageId)).size).toBe(3)
  // The bytes come back exactly as they went in.
  const bytes = await page.evaluate(async (id) => window.bytesOf((await window.store.getSources(id))[0].bytes), id)
  expect(bytes).toEqual(PDF)
})

test('lists the most recently changed first, and deletes a document with its sources', async ({ page }) => {
  await open(page)
  const first = await add(page, 'first.pdf')
  const second = await add(page, 'second.pdf')
  const ids = async () => (await page.evaluate(() => window.store.listDocuments())).map((document) => document.id)
  expect((await ids()).filter((id) => id === first || id === second)).toEqual([second, first])

  await page.evaluate((id) => window.store.deleteDocument(id), second)
  expect(await ids()).not.toContain(second)
  expect(await page.evaluate((id) => window.store.getSources(id), second)).toEqual([])
  expect(await ids()).toContain(first) // and only that one
})

test('a thumbnail changes neither the revision nor the time', async ({ page }) => {
  await open(page)
  const id = await add(page, 'thumb.pdf')
  const before = await page.evaluate((id) => window.store.getDocument(id), id)
  await page.evaluate((id) => window.store.setThumbnail(id, new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })), id)
  const after = await page.evaluate((id) => window.store.getDocument(id), id)
  expect(after).toMatchObject({ revision: before!.revision, updatedAt: before!.updatedAt })
  expect(await page.evaluate(async (id) => window.bytesOf((await window.store.getDocument(id))!.thumbnail!), id)).toEqual([1, 2, 3])
})

test('says when there is no room, before writing and when the write is refused', async ({ page }) => {
  await open(page)
  const cdp = await page.context().newCDPSession(page)
  const origin = new URL(page.url()).origin
  const reason = () => page.evaluate(() => window.reasonOf(() => window.store.addDocument('big.pdf', new Uint8Array(2_000_000), 1)))

  // The estimate already shows there isn't room.
  await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1_000_000 })
  expect(await reason()).toBe('no-space')
  expect(await page.evaluate(() => window.counts())).toMatchObject({ sources: 0, documents: 0 })

  // The estimate is wrong, and the browser refuses the write.
  await page.evaluate(() => {
    navigator.storage.estimate = async () => ({ usage: 0, quota: 1e12 })
  })
  expect(await reason()).toBe('no-space')
  expect(await page.evaluate(() => window.counts())).toMatchObject({ sources: 0, documents: 0 }) // nothing half-written

  // An estimate that fails is no answer: the write decides, and here it succeeds.
  await cdp.send('Storage.overrideQuotaForOrigin', { origin })
  await page.evaluate(() => {
    navigator.storage.estimate = async () => Promise.reject(new Error('unavailable'))
  })
  expect(await reason()).toBe('none')
  expect(await page.evaluate(() => window.counts())).toMatchObject({ sources: 1, documents: 1 })
})

test('orders changes made in the same millisecond', async ({ page }) => {
  await open(page)
  await page.evaluate(() => {
    Date.now = () => 1_700_000_000_000 // the clock stands still
    // Ids that sort against the order they're made in, so ties broken by id would always come out wrong.
    let next = 1000
    crypto.randomUUID = () => `${--next}-0000-0000-0000-000000000000` as ReturnType<typeof crypto.randomUUID>
  })
  const ids: string[] = []
  for (const name of ['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf']) ids.push(await add(page, name))
  expect((await page.evaluate(() => window.store.listDocuments())).map((document) => document.id)).toEqual(ids.reverse())
})

test('says the browser refused to keep the data only when it did', async ({ page }) => {
  await open(page)
  type Answer = 'yes' | 'no' | 'fails' | 'missing'
  const ask = (persisted: Answer, persist: Answer) =>
    page.evaluate(
      async ([persisted, persist]) => {
        const fake = (answer: string) =>
          answer === 'missing' ? undefined : async () => (answer === 'fails' ? Promise.reject(new Error('down')) : answer === 'yes')
        Object.defineProperty(navigator.storage, 'persisted', { value: fake(persisted), configurable: true })
        Object.defineProperty(navigator.storage, 'persist', { value: fake(persist), configurable: true })
        return [String(await window.store.requestPersistence()), String(await window.store.isPersisted())]
      },
      [persisted, persist],
    )
  expect(await ask('yes', 'no')).toEqual(['true', 'true'])
  expect(await ask('no', 'yes')).toEqual(['true', 'false'])
  expect(await ask('no', 'no')).toEqual(['false', 'false']) // a refusal
  expect(await ask('no', 'fails')).toEqual(['undefined', 'false'])
  expect(await ask('fails', 'yes')).toEqual(['undefined', 'undefined'])
  expect(await ask('missing', 'no')).toEqual(['undefined', 'undefined'])
  expect(await ask('no', 'missing')).toEqual(['undefined', 'false'])
})

test('finishes what it was writing before it closes for an update', async ({ page }) => {
  await open(page)
  const after = await page.evaluate(async () => {
    const order: string[] = []
    const adding = window.store.addDocument('last.pdf', new Uint8Array(5_000_000), 1).then(() => order.push('written'))
    await window.store.listDocuments() // so the write has begun
    await window.store.finishAndClose().then(() => order.push('closed'))
    await adding
    return { order, reason: await window.reasonOf(() => window.store.listDocuments()) }
  })
  expect(after).toEqual({ order: ['written', 'closed'], reason: 'outdated' })
  expect(await page.evaluate(() => window.counts())).toMatchObject({ sources: 1, documents: 1 })
})

test('steps aside for a newer version in another tab', async ({ page, context }) => {
  await open(page)
  await add(page, 'old.pdf')
  const newer = await context.newPage()
  await open(newer)
  // The newer version's upgrade isn't blocked by the open connection in the first tab.
  await newer.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('openink', 99)
        request.onblocked = () => reject(new Error('blocked'))
        request.onsuccess = () => {
          request.result.close()
          resolve()
        }
        request.onerror = () => reject(request.error)
      }),
  )
  // And the first tab says it's out of date rather than reading or writing data it doesn't understand.
  expect(await page.evaluate(() => window.reasonOf(() => window.store.listDocuments()))).toBe('outdated')
  expect(await newer.evaluate(() => window.reasonOf(() => window.store.listDocuments()))).toBe('outdated')
})

for (const version of [1, 2, 3, 4, 5, 6]) test(`brings a version ${version} database up to date with its documents`, async ({ page }) => {
  await open(page)
  await page.evaluate(
    (version) =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('openink', version)
        request.onerror = () => reject(request.error)
        request.onupgradeneeded = () => {
          const db = request.result
          db.createObjectStore('sources', { keyPath: 'id' }).createIndex('documentId', 'documentId')
          const documents = db.createObjectStore('documents', { keyPath: 'id' })
          documents.createIndex('updatedAt', 'updatedAt')
          documents.add({ id: 'old', title: 'Old', revision: 0, pages: [], items: [], formValues: {}, createdAt: 1, updatedAt: 1 })
          if (version < 2) return
          db.createObjectStore('history', { keyPath: 'documentId' })
          db.createObjectStore('pictures', { keyPath: ['documentId', 'id'] })
          if (version < 3) return
          db.createObjectStore('signatures', { keyPath: 'id' })
          db.createObjectStore('profile')
          if (version < 4) return
          db.createObjectStore('certificate')
        }
        request.onsuccess = () => {
          request.result.close()
          resolve()
        }
      }),
    version,
  )
  expect(await page.evaluate(() => window.store.getEdit('old'))).toEqual({ pages: [], items: [], formValues: {}, revision: 0, undo: [], redo: [], pictures: [] })
  expect(await page.evaluate(() => window.store.saveEdit('old', 0, { pages: [], items: [], formValues: {}, undo: [], redo: [], pictures: [], sources: [] }))).toBe(1)
  expect(await keep(page, 'a')).toBe('none')
  expect(await kept(page)).toEqual(['a, default'])
  expect(await page.evaluate(() => window.store.getProfile())).toBeUndefined()
  expect(await page.evaluate(() => window.store.getCertificate())).toBeUndefined()
})

test('a finished copy is kept only for the revision it was made from, and never brings a document back', async ({ page }) => {
  await open(page)
  const id = await add(page, 'a.pdf')
  const keepFor = (id: string, revision: number) =>
    page.evaluate(
      ([id, revision]) => window.reasonOf(() => window.store.keepSigned(id, { revision, sessionId: new Uint8Array(16), removed: [], signer: '', location: '', flatten: true, keepFiles: false, createdAt: 1 })),
      [id, revision] as const,
    )
  const isSigned = () => page.evaluate(async (id) => window.store.isSigned((await window.store.getDocument(id))!), id)
  expect(await keepFor(id, 1)).toBe('changed')
  expect(await isSigned()).toBe(false)
  expect(await keepFor(id, 0)).toBe('none')
  expect(await isSigned()).toBe(true)
  await page.evaluate((id) => window.store.saveEdit(id, 0, { pages: [], items: [], formValues: {}, undo: [], redo: [], pictures: [], sources: [] }), id)
  expect(await isSigned()).toBe(false)
  await page.evaluate((id) => window.store.deleteDocument(id), id)
  expect(await keepFor(id, 1)).toBe('gone')
  expect(await page.evaluate(() => window.counts())).toMatchObject({ documents: 0 })
})

test('a finished copy called off while it is being written is not kept', async ({ page }) => {
  await open(page)
  const id = await add(page, 'a.pdf')
  const kept = await page.evaluate(async (id) => {
    const calling = new AbortController()
    const put = IDBObjectStore.prototype.put
    // The write has been asked for, and hasn't been done.
    IDBObjectStore.prototype.put = function (...args) {
      const request = put.apply(this, args)
      calling.abort()
      return request
    }
    const signed = { revision: 0, sessionId: new Uint8Array(16), removed: [], signer: '', location: '', flatten: true, keepFiles: false, createdAt: 1 }
    const failed = await window.store.keepSigned(id, signed, calling.signal).then(() => false, () => true)
    IDBObjectStore.prototype.put = put
    return { failed, signed: window.store.isSigned((await window.store.getDocument(id))!) }
  }, id)
  expect(kept).toEqual({ failed: true, signed: false })
})

// Saved signatures and initials.
const keep = (page: Page, id: string, kind: 'signature' | 'initials' = 'signature') =>
  page.evaluate(
    ([id, kind]) =>
      window.reasonOf(() =>
        window.store.addSignature({ id, kind, source: 'draw', ink: '#000', png: new Blob([id], { type: 'image/png' }), width: 100, height: 40 }),
      ),
    [id, kind] as const,
  )
const kept = (page: Page, kind: 'signature' | 'initials' = 'signature') =>
  page.evaluate(
    async (kind) => (await window.store.listSignatures(kind)).map(({ id, isDefault }) => id + (isDefault ? ', default' : '')),
    kind,
  )

test('keeps signatures and initials, each with one default, across a reload', async ({ page }) => {
  await open(page)
  for (const id of ['a', 'b', 'c']) expect(await keep(page, id)).toBe('none')
  expect(await keep(page, 'i', 'initials')).toBe('none')
  await page.evaluate(() => window.store.updateProfile({ name: 'Zoe Ink' }))
  await page.reload()
  await page.waitForFunction(() => 'store' in window)
  expect(await kept(page)).toEqual(['a, default', 'b', 'c'])
  expect(await kept(page, 'initials')).toEqual(['i, default'])
  expect(await page.evaluate(() => window.store.getProfile())).toEqual({ name: 'Zoe Ink' })
  expect(await page.evaluate(async () => window.bytesOf((await window.store.listSignatures('signature'))[1].png))).toEqual([98])

  await page.evaluate(() => window.store.setDefaultSignature('c'))
  expect(await kept(page)).toEqual(['a', 'b', 'c, default'])
  await page.evaluate(() => window.store.deleteSignature('b'))
  expect(await kept(page)).toEqual(['a', 'c, default'])
  await page.evaluate(() => window.store.setDefaultSignature('b')) // gone meanwhile
  expect(await kept(page)).toEqual(['a', 'c, default'])
  await keep(page, 'd')
  await page.evaluate(() => window.store.deleteSignature('c')) // the oldest left takes over
  expect(await kept(page)).toEqual(['a, default', 'd'])
  expect(await kept(page, 'initials')).toEqual(['i, default'])
  await page.evaluate(async () => {
    for (const id of ['a', 'd', 'd']) await window.store.deleteSignature(id)
  })
  expect(await kept(page)).toEqual([])
})

test('the profile keeps what two tabs say about different things at once', async ({ page, context }) => {
  await open(page)
  const other = await context.newPage()
  await open(other)
  await page.evaluate(() => window.store.updateProfile({ name: 'Zoe Ink', email: 'old@example.com' }))
  await Promise.all([
    page.evaluate(() => window.store.updateProfile({ email: 'zoe@example.com' })),
    other.evaluate(() => window.store.updateProfile({ company: 'Ink & Co', dateFormat: 'yyyy-MM-dd' })),
  ])
  expect(await page.evaluate(() => window.store.getProfile())).toEqual({
    name: 'Zoe Ink',
    email: 'zoe@example.com',
    company: 'Ink & Co',
    dateFormat: 'yyyy-MM-dd',
  })
})

test('keeps no more than five, even when two tabs save at once', async ({ page, context }) => {
  await open(page)
  const other = await context.newPage()
  await open(other)
  // The first of all too: whichever tab is later, there is one default.
  expect(await Promise.all([keep(page, 'a'), keep(other, 'b')])).toEqual(['none', 'none'])
  expect((await kept(page)).filter((name) => name.endsWith('default'))).toHaveLength(1)
  for (const id of ['c', 'd']) await keep(page, id)
  expect((await Promise.all([keep(page, 'e'), keep(other, 'f')])).sort()).toEqual(['none', 'too-many'])
  expect(await kept(page)).toHaveLength(5)
  expect(await keep(page, 'i', 'initials')).toBe('none') // counted apart
})

test('a change to the saved signatures that is refused halfway changes nothing', async ({ page }) => {
  await open(page)
  for (const id of ['a', 'b']) await keep(page, id)
  const refused = (id: string, change: 'setDefaultSignature' | 'deleteSignature', after: number) =>
    page.evaluate(
      async ([id, change, after]) => {
        const put = IDBObjectStore.prototype.put
        let count = 0
        IDBObjectStore.prototype.put = function (...record) {
          if (count++ === after) throw new DOMException('No room', 'QuotaExceededError')
          return put.apply(this, record)
        }
        const reason = await window.reasonOf(() => window.store[change](id))
        IDBObjectStore.prototype.put = put
        return reason
      },
      [id, change, after] as const,
    )
  expect(await refused('b', 'setDefaultSignature', 1)).toBe('no-space')
  expect(await kept(page)).toEqual(['a, default', 'b'])
  expect(await refused('a', 'deleteSignature', 0)).toBe('no-space')
  expect(await kept(page)).toEqual(['a, default', 'b'])
})

// The editor, in the page as window.editor.
const PLACE = { pageId: 'p1', x: 10, y: 20, w: 100, h: 40, rotation: 0 as const }
const edit = (page: Page, id: string) => page.evaluate((id) => void (window.editor = window.openEditor(id, [], async (_, __, now) => now())), id)
const editing = (page: Page) =>
  page.evaluate(() => {
    const { mode, items, undo, redo, saved, selected, problem, pictures } = window.editor.state.getState()
    const reason = problem instanceof window.store.StoreError ? problem.reason : problem && 'other'
    const at = items.map(({ x }) => x)
    return { mode, at, undo: undo.length, redo: redo.length, saved, selected: selected.length, reason, pictures: pictures.size }
  })
const place = (page: Page, x = 10) =>
  page.evaluate(([place, x]) => window.editor.place({ ...place, x }, { type: 'signature', props: { pictureId: 'ink', ink: '#000' } }, new Blob(['png'])), [PLACE, x] as const)
const move = (page: Page, x: number, held = false) =>
  page.evaluate(
    ([place, x, held]) => window.editor.change({ [window.editor.state.getState().items[0].id]: { ...place, x } }, held),
    [PLACE, x, held] as const,
  )
const ready = (page: Page, mode = 'edit') => expect.poll(async () => (await editing(page)).mode).toBe(mode)
const isSaved = (page: Page) => expect.poll(async () => (await editing(page)).saved).toBe(true)

test('changes, copies and deletes several as one step, and leaves the locked ones alone', async ({ page }) => {
  await open(page)
  await edit(page, await add(page, 'several.pdf'))
  await ready(page)
  for (const x of [10, 20, 30]) await place(page, x)
  /** Runs one change on the items, by their place in the order, and says what is there after it. */
  const run = async (change: 'move' | 'hold' | 'same' | 'copy' | 'remove' | 'lock' | 'unlock' | 'undo' | 'redo' | 'front', ...which: number[]) => {
    await page.evaluate(
      ([change, which]) => {
        const { editor } = window
        const items = editor.state.getState().items.filter((_, at) => which.includes(at))
        const ids = items.map(({ id }) => id)
        const each = <T>(to: (item: (typeof items)[number]) => T) => Object.fromEntries(items.map((item) => [item.id, to(item)]))
        if (change === 'undo') editor.undo()
        else if (change === 'redo') editor.redo()
        else if (change === 'same') editor.change(each(({ x }) => ({ x })))
        else if (change === 'remove') editor.remove(ids)
        else if (change === 'front') editor.order(ids[0], 1)
        else if (change === 'copy') editor.duplicate(each((item) => ({ ...item, x: item.x + 5 })))
        else if (change === 'lock' || change === 'unlock') editor.change(each(() => ({ locked: change === 'lock' })))
        else editor.change(each(({ x }) => ({ x: x + 100 })), change === 'hold')
      },
      [change, which] as const,
    )
    const { at, undo, selected } = await editing(page)
    return [at.join(' '), undo, selected]
  }
  expect(await run('move', 0, 2)).toEqual(['110 20 130', 4, 1])
  expect(await run('hold', 0, 2)).toEqual(['210 20 230', 4, 1]) // the same two go on
  expect(await run('hold', 0)).toEqual(['310 20 230', 5, 1]) // and one of them alone doesn't
  expect(await run('undo')).toEqual(['210 20 230', 4, 1])
  expect(await run('undo')).toEqual(['10 20 30', 3, 1])
  expect(await run('same', 0, 2)).toEqual(['10 20 30', 3, 1]) // no step, and what undo came back from stays to redo
  expect(await run('redo')).toEqual(['210 20 230', 4, 1])
  expect(await run('undo')).toEqual(['10 20 30', 3, 1])
  expect(await run('copy', 0, 1)).toEqual(['10 20 30 15 25', 4, 2])
  expect(await run('undo')).toEqual(['10 20 30', 3, 0])

  expect(await run('lock', 1)).toEqual(['10 20 30', 4, 0])
  expect(await run('move', 0, 1)).toEqual(['110 20 30', 5, 0])
  expect(await run('move', 1)).toEqual(['110 20 30', 5, 0])
  expect(await run('front', 1)).toEqual(['110 20 30', 5, 0])
  expect(await run('copy', 1)).toEqual(['110 20 30 25', 6, 1])
  expect(await run('move', 3)).toEqual(['110 20 30 125', 7, 1]) // the copy isn't locked
  expect(await run('remove', 0, 1, 2, 3)).toEqual(['20', 8, 0])
  expect(await run('undo')).toEqual(['110 20 30 125', 7, 0])
  expect(await run('unlock', 1)).toEqual(['110 20 30 125', 8, 0])
  expect(await run('remove', 1)).toEqual(['110 30 125', 9, 0])
  expect(await run('front', 1)).toEqual(['110 125 30', 10, 0])
})

test('saves every change with its undo history, across a reload', async ({ page }) => {
  await open(page)
  const id = await add(page, 'edit.pdf')
  const other = await add(page, 'other.pdf')
  await edit(page, id)
  await ready(page)
  await place(page)
  await place(page, 300) // the same picture, kept once
  await move(page, 50)
  await move(page, 51, true) // a held key
  await move(page, 52, true)
  await isSaved(page)
  expect(await editing(page)).toMatchObject({ at: [52, 300], undo: 3, redo: 0, selected: 1, pictures: 1 })
  const record = await page.evaluate((id) => window.store.getDocument(id), id)
  expect(record!.revision).toBeGreaterThan(0)
  expect((await page.evaluate(() => window.store.listDocuments()))[0].id).toBe(id) // the latest changed

  await page.reload()
  await page.waitForFunction(() => 'store' in window)
  await edit(page, id)
  await ready(page)
  expect(await editing(page)).toMatchObject({ at: [52, 300], undo: 3, redo: 0, saved: true, pictures: 1 })
  await page.evaluate(() => window.editor.undo())
  expect(await editing(page)).toMatchObject({ at: [10, 300], undo: 2, redo: 1 })
  await page.evaluate(() => window.editor.redo())
  expect(await editing(page)).toMatchObject({ at: [52, 300], undo: 3, redo: 0 })
  await page.evaluate(() => window.editor.remove([window.editor.state.getState().items[0].id]))
  expect(await editing(page)).toMatchObject({ at: [300], undo: 4 })
  await page.evaluate(() => window.editor.undo())
  expect(await editing(page)).toMatchObject({ at: [52, 300], redo: 1 })
  await move(page, 60) // a new change leaves nothing to redo
  expect(await editing(page)).toMatchObject({ at: [60, 300], undo: 4, redo: 0 })
  for (let x = 0; x < 110; x++) await move(page, x)
  expect((await editing(page)).undo).toBe(100)
  await page.evaluate(() => window.editor.close())

  // Deleting takes the pictures and the history along, and only this document's.
  const left = () =>
    page.evaluate(([id, other]) => Promise.all([window.store.getEdit(id), window.store.getEdit(other)]), [id, other] as const)
  expect((await left())[0]!.pictures).toHaveLength(1)
  await page.evaluate((other) => {
    const pictures = [{ id: 'ink', documentId: other, png: new Blob() }]
    return window.store.saveEdit(other, 0, { pages: [], items: [], formValues: {}, undo: [[]], redo: [], pictures, sources: [] })
  }, other)
  await page.evaluate((id) => window.store.deleteDocument(id), id)
  const [gone, kept] = await left()
  expect(gone).toBeUndefined()
  expect(kept).toMatchObject({ undo: [[]], pictures: [{ id: 'ink' }] })
  expect(await page.evaluate(() => window.counts())).toEqual({ sources: 1, documents: 1, history: 1, pictures: 1 })
})

test('a field is placed only for a person on the list, and goes along when they are taken off it', async ({ page }) => {
  await open(page)
  await edit(page, await add(page, 'ask.pdf'))
  await ready(page)
  const counts = await page.evaluate((place) => {
    const { editor } = window
    const field = () => editor.place(place, { type: 'ask', props: { personId: 'ann', field: 'text', required: true, ink: '#000000' } })
    const count = () => editor.state.getState().items.length
    const seen: number[] = []
    const then = (act: () => void) => {
      act()
      seen.push(count())
    }
    then(field) // for nobody
    then(() => editor.ask([{ id: 'ann', name: 'Ann', email: '', ink: '#000000' }]))
    then(field)
    then(() => editor.ask([]))
    then(field) // still in hand as she went
    then(editor.undo)
    return seen
  }, PLACE)
  expect(counts).toEqual([0, 0, 1, 0, 0, 1])
})

test('what is typed or held is one step, and never joins one that undo came back to', async ({ page }) => {
  await open(page)
  await edit(page, await add(page, 'held.pdf'))
  await ready(page)
  await place(page)
  await move(page, 20)
  await move(page, 21, true)
  await move(page, 30)
  await page.evaluate(() => window.editor.undo())
  expect(await editing(page)).toMatchObject({ at: [21], undo: 2, redo: 1 })
  await move(page, 22, true) // a step of its own, or undo would pass over 21
  await move(page, 23, true)
  expect(await editing(page)).toMatchObject({ at: [23], undo: 3, redo: 0 })
  await page.evaluate(() => window.editor.undo())
  expect(await editing(page)).toMatchObject({ at: [21], undo: 2, redo: 1 })
})

test('what is filled in on a form is kept by the field\'s name, with its undo history, across a reload', async ({ page }) => {
  await open(page)
  const id = await add(page, 'form.pdf')
  const begin = async () => {
    await edit(page, id)
    await ready(page)
  }
  await begin()
  const fill = (field: string, value: string | undefined, held = false) => page.evaluate(([field, value, held]) => window.editor.fill(field, value, held), [field, value, held] as const)
  const go = (way: 'undo' | 'redo') => page.evaluate((way) => window.editor[way](), way)
  const values = () => page.evaluate(() => [...window.editor.state.getState().values])
  await fill('You.Name', 'A')
  await fill('You.Name', 'Ann', true)
  await fill('__proto__', 'on') // any name is only a name
  await fill('You.Name', 'Anna')
  await fill('Agree', 'Yes')
  await fill('Agree', undefined) // as the file has it
  const all = [['You.Name', 'Anna'], ['__proto__', 'on']]
  expect(await values()).toEqual(all)
  expect(await editing(page)).toMatchObject({ undo: 5, redo: 0 })
  await isSaved(page)

  await page.reload()
  await page.waitForFunction(() => 'store' in window)
  await begin()
  expect(await values()).toEqual(all)
  for (let step = 0; step < 3; step++) await go('undo')
  expect(await values()).toEqual([['You.Name', 'Ann'], ['__proto__', 'on']])
  for (let step = 0; step < 2; step++) await go('undo')
  expect(await values()).toEqual([])
  await go('redo')
  expect(await values()).toEqual([['You.Name', 'Ann']])
  expect(await editing(page)).toMatchObject({ undo: 1, redo: 4 })
  await isSaved(page)
  expect((await page.evaluate((id) => window.store.getEdit(id), id))!.formValues).toEqual({ 'You.Name': 'Ann' })
})

test('one tab edits at a time, and the next takes over where it left off', async ({ page, context }) => {
  await open(page)
  const id = await add(page, 'shared.pdf')
  await edit(page, id)
  await ready(page)
  const second = await context.newPage()
  await open(second)
  await edit(second, id)
  await ready(second, 'elsewhere')
  await place(second)
  expect(await editing(second)).toMatchObject({ at: [], saved: true }) // it only reads

  // At once: what is left is saved before the other tab begins.
  await page.evaluate((place) => {
    window.editor.place(place, { type: 'signature', props: { pictureId: 'ink', ink: '#000' } }, new Blob(['png']))
    void window.editor.close()
  }, PLACE)
  await ready(second)
  expect(await editing(second)).toMatchObject({ at: [10], undo: 1, pictures: 1 })
})

test('a document changed behind its back is read again, not overwritten', async ({ page }) => {
  await open(page)
  const id = await add(page, 'raced.pdf')
  await edit(page, id)
  await ready(page)
  // As a tab without Web Locks would.
  await page.evaluate(
    ([id, place]) => {
      const theirs = { ...place, id: 'theirs', type: 'signature' as const, x: 99, props: { pictureId: 'none', ink: '#000' } }
      return window.store.saveEdit(id, 0, { pages: [], items: [theirs], formValues: {}, undo: [], redo: [], pictures: [], sources: [] })
    },
    [id, PLACE] as const,
  )
  await place(page)
  await expect.poll(async () => (await editing(page)).reason).toBe('changed')
  expect(await editing(page)).toMatchObject({ mode: 'edit', at: [99], saved: true })
  await move(page, 98) // and editing goes on from there
  await isSaved(page)
  expect((await page.evaluate((id) => window.store.getEdit(id), id))!.items[0].x).toBe(98)

  await page.evaluate((id) => window.store.deleteDocument(id), id)
  await move(page, 97)
  await expect.poll(async () => (await editing(page)).reason).toBe('gone')
  expect(await editing(page)).toMatchObject({ mode: 'stopped', saved: false })
})

test('a change that could not be saved stays, and is saved on trying again', async ({ page }) => {
  await open(page)
  const cdp = await page.context().newCDPSession(page)
  const origin = new URL(page.url()).origin
  // Before the first write: set once the storage is in use, Chromium does not apply it.
  await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1_000_000 })
  const id = await add(page, 'full.pdf')
  await edit(page, id)
  await ready(page)
  await page.evaluate((place) => window.editor.place(place, { type: 'signature', props: { pictureId: 'ink', ink: '#000' } }, new Blob([new Uint8Array(2_000_000)])), PLACE)
  await expect.poll(() => editing(page)).toMatchObject({ mode: 'edit', at: [10], saved: false, reason: 'no-space' })
  expect(await page.evaluate((id) => window.store.getEdit(id), id)).toMatchObject({ revision: 0, items: [], pictures: [] })

  await cdp.send('Storage.overrideQuotaForOrigin', { origin })
  await expect(async () => {
    await page.evaluate(() => window.editor.retry())
    expect((await editing(page)).saved).toBe(true)
  }).toPass()
  const after = await editing(page)
  expect(after.at).toEqual([10])
  expect(after.reason).toBeUndefined()
  expect(await page.evaluate((id) => window.store.getEdit(id), id)).toMatchObject({ revision: 1, pictures: [{ id: 'ink' }] })
})

test('an update waits for the last change and lets no other begin', async ({ page }) => {
  await open(page)
  const id = await add(page, 'update.pdf')
  await edit(page, id)
  await ready(page)
  await page.evaluate(async (place) => {
    const { editor, store } = window
    const ink = { type: 'signature' as const, props: { pictureId: 'ink', ink: '#000' } }
    editor.place(place, ink, new Blob(['png']))
    const closing = store.finishAndClose()
    editor.place({ ...place, x: 500 }, ink) // too late
    await closing
  }, PLACE)
  expect(await editing(page)).toMatchObject({ mode: 'stopped', at: [10], saved: true })
  await page.reload()
  await page.waitForFunction(() => 'store' in window)
  expect((await page.evaluate((id) => window.store.getEdit(id), id))!.items.map(({ x }) => x)).toEqual([10])
})

test('a write that is refused halfway leaves nothing of the change behind', async ({ page }) => {
  await open(page)
  const id = await add(page, 'whole.pdf')
  const refuse = (method: 'put' | 'add', name: string) =>
    page.evaluate(
      ([method, name]) => {
        const write = IDBObjectStore.prototype[method]
        IDBObjectStore.prototype[method] = function (...record) {
          if (this.name !== name) return write.apply(this, record)
          IDBObjectStore.prototype[method] = write // once
          throw new DOMException('No room', 'QuotaExceededError')
        }
      },
      [method, name] as const,
    )
  for (const name of ['history', 'pictures']) {
    await refuse('put', name)
    const reason = await page.evaluate(([id, place]) => {
      const items = [{ ...place, id: 'one', type: 'signature' as const, props: { pictureId: 'ink', ink: '#000' } }]
      const pictures = [{ id: 'ink', documentId: id, png: new Blob(['png']) }]
      return window.reasonOf(() => window.store.saveEdit(id, 0, { pages: [], items, formValues: {}, undo: [[]], redo: [], pictures, sources: [] }))
    }, [id, PLACE] as const)
    expect(reason).toBe('no-space')
    expect(await page.evaluate((id) => window.store.getEdit(id), id)).toEqual({ pages: expect.any(Array), revision: 0, items: [], formValues: {}, undo: [], redo: [], pictures: [] })
  }
  await refuse('add', 'documents')
  expect(await page.evaluate((bytes) => window.reasonOf(() => window.store.addDocument('b.pdf', new Uint8Array(bytes), 1)), PDF)).toBe('no-space')
  expect(await page.evaluate(() => window.counts())).toEqual({ sources: 1, documents: 1, history: 0, pictures: 0 })
})

test('an update does not go ahead while a change cannot be saved, even one left behind', async ({ page }) => {
  await open(page)
  const id = await add(page, 'unsaved.pdf')
  await edit(page, id)
  await ready(page)
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...record) {
      if ('full' in window) throw new DOMException('No room', 'QuotaExceededError')
      return put.apply(this, record)
    }
    Object.assign(window, { full: true })
  })
  await place(page)
  await expect.poll(async () => (await editing(page)).reason).toBe('no-space')
  expect(await page.evaluate(() => window.store.finishAndClose())).toBe(false)
  await move(page, 20) // and editing carries on
  expect(await editing(page)).toMatchObject({ mode: 'edit', at: [20], saved: false })

  await page.evaluate(() => window.editor.close()) // as leaving the document does
  expect(await page.evaluate(() => window.store.finishAndClose())).toBe(false)
  await page.evaluate(() => Reflect.deleteProperty(window, 'full'))
  expect(await page.evaluate(() => window.store.finishAndClose())).toBe(true)
  await page.reload()
  await page.waitForFunction(() => 'store' in window)
  expect((await page.evaluate((id) => window.store.getEdit(id), id))!.items.map(({ x }) => x)).toEqual([20])
})

test('keeps an added file for as long as a page, undo or redo has it, and the first one always', async ({ page }) => {
  await open(page)
  const id = await add(page, 'base.pdf')
  const other = await add(page, 'other.pdf')
  /** Saves pages from these files, and says which are stored. */
  const save = (revision: number, now: string[], added: string[], before: string[] = []) =>
    page.evaluate(
      async ([id, revision, now, added, before]) => {
        const pages = (names: string[]) => names.map((name) => ({ pageId: name, sourceId: name, sourceIndex: 0, rotation: 0 as const }))
        const sources = added.map((name) => ({ id: name, documentId: id, name, pageCount: 1, bytes: new Blob(['%PDF']) }))
        const undo = before.length ? [{ pages: pages(before).map((before, at) => ({ at, before })), items: [] }] : []
        await window.store.saveEdit(id, revision, { pages: pages(now), items: [], formValues: {}, undo, redo: [], pictures: [], sources })
        return (await window.store.getSources(id)).map(({ name }) => name).toSorted()
      },
      [id, revision, now, added, before] as const,
    )
  const [base] = await page.evaluate(async (id) => (await window.store.getSources(id)).map(({ id }) => id), id)
  expect(await save(0, [base], [])).toEqual(['base.pdf'])
  expect(await save(1, [base, 'a', 'b'], ['a', 'b', 'unused'])).toEqual(['a', 'b', 'base.pdf'])
  expect((await page.evaluate((id) => window.store.getDocument(id), id))!.baseId).toBe(base)
  expect(await save(2, ['a'], [], ['b'])).toEqual(['a', 'b', 'base.pdf']) // undo has the one, and no page the first
  expect(await save(3, ['a'], [])).toEqual(['a', 'base.pdf'])
  expect(await save(4, [base], [])).toEqual(['base.pdf'])
  expect(await page.evaluate(async (id) => (await window.store.getSources(id)).length, other)).toBe(1)
})

test('an added file that is ready only after its document was left changes nothing', async ({ page }) => {
  await open(page)
  const id = await add(page, 'left.pdf')
  await edit(page, id)
  await ready(page)
  const added = await page.evaluate(async (id) => {
    const { editor } = window
    const file = { id: 'late', documentId: id, name: 'late.pdf', pageCount: 1, bytes: new Blob(['late']) }
    const change = () => ({ pages: [{ at: 0, after: { pageId: 'late', sourceId: 'late', sourceIndex: 0, rotation: 0 as const } }], items: [] })
    const closing = editor.close()
    const during = await editor.arrange(change, file)
    await closing
    return [during, await editor.arrange(change, file)]
  }, id)
  expect(added).toEqual([false, false])
  expect(await page.evaluate(async (id) => (await window.store.getSources(id)).map(({ name }) => name), id)).toEqual(['left.pdf'])
})

test('a deleted document whose pages could not be shown does not hold up an update', async ({ page }) => {
  await open(page)
  const id = await add(page, 'deleted.pdf')
  await edit(page, id)
  await ready(page)
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...record) {
      if ('full' in window) throw new DOMException('No room', 'QuotaExceededError')
      return put.apply(this, record)
    }
    Object.assign(window, { full: true })
  })
  await place(page)
  await expect.poll(async () => (await editing(page)).reason).toBe('no-space')
  await page.evaluate(() => window.editor.close())
  await page.evaluate((id) => {
    window.editor = window.openEditor(id, [], async () => {
      throw new Error('The writer stopped')
    })
  }, id)
  await ready(page, 'stopped')
  await page.evaluate((id) => window.store.deleteDocument(id), id)
  expect(await page.evaluate(() => window.store.finishAndClose())).toBe(true)
})

test('what was not saved is still there after its pages could not be shown', async ({ page }) => {
  await open(page)
  const id = await add(page, 'left.pdf')
  await edit(page, id)
  await ready(page)
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...record) {
      if ('full' in window) throw new DOMException('No room', 'QuotaExceededError')
      return put.apply(this, record)
    }
    Object.assign(window, { full: true })
  })
  await place(page)
  await expect.poll(async () => (await editing(page)).reason).toBe('no-space')
  await page.evaluate(() => window.editor.close())

  // Twice, as leaving after the first is what lost it.
  for (let time = 0; time < 2; time++) {
    await page.evaluate((id) => {
      window.editor = window.openEditor(id, [], async () => {
        throw new Error('The writer stopped')
      })
    }, id)
    await ready(page, 'stopped')
    expect(await editing(page)).toMatchObject({ at: [10], saved: false })
    await page.evaluate(() => window.editor.close())
  }
  await page.evaluate(() => Reflect.deleteProperty(window, 'full'))
  await edit(page, id)
  await ready(page)
  await isSaved(page) // by itself
  expect(await editing(page)).toMatchObject({ at: [10], reason: undefined })
  expect((await page.evaluate((id) => window.store.getEdit(id), id))!.items.map(({ x }) => x)).toEqual([10])
})

test('a document still opening as an update begins cannot be changed', async ({ page }) => {
  await open(page)
  const id = await add(page, 'opening.pdf')
  await edit(page, id)
  await ready(page)
  await place(page)
  await isSaved(page)
  await page.reload()
  await page.waitForFunction(() => 'store' in window)
  await page.evaluate(
    async ([id, place]) => {
      const editor = (window.editor = window.openEditor(id, [], async (_, __, now) => now()))
      let goOn = () => {}
      const busy = new Promise<boolean>((resolve) => (goOn = () => resolve(true)))
      window.store.beforeClosing(() => busy, () => {}) // the update waits for this, long enough for the document to open
      const closing = window.store.finishAndClose()
      await new Promise<void>((opened) => editor.state.subscribe(({ items }) => items.length && opened()))
      await new Promise((resolve) => setTimeout(resolve)) // what comes after the reading is over too
      editor.place({ ...place, x: 500 }, { type: 'signature', props: { pictureId: 'ink', ink: '#000' } }, new Blob(['png']))
      goOn()
      await closing
    },
    [id, PLACE] as const,
  )
  expect(await editing(page)).toMatchObject({ mode: 'stopped', at: [10], saved: true })
})

test('a tab let in to a document after an update began cannot change it', async ({ page, context }) => {
  await open(page)
  const id = await add(page, 'late.pdf')
  await edit(page, id)
  await ready(page)
  const second = await context.newPage()
  await open(second)
  await edit(second, id)
  await ready(second, 'elsewhere')
  await second.evaluate(() => {
    const busy = new Promise<boolean>((resolve) => Object.assign(window, { goOn: () => resolve(true) }))
    window.store.beforeClosing(() => busy, () => {}) // the update waits for this, long enough for the other tab to let go
    Object.assign(window, { closing: window.store.finishAndClose() })
  })

  await place(page)
  await page.evaluate(() => window.editor.close())
  await expect.poll(async () => (await editing(second)).at).toEqual([10]) // it has the lock, and has read what was saved
  await place(second, 500)
  expect(await editing(second)).toMatchObject({ mode: 'stopped', at: [10], saved: true })
  const closed = await second.evaluate(() => {
    const { goOn, closing } = window as unknown as { goOn: () => void; closing: Promise<boolean> }
    goOn()
    return closing
  })
  expect(closed).toBe(true)
})

test("a restored document can't be written over by a tab that still has the old one", async ({ page }) => {
  await open(page)
  const id = await add(page, 'lease.pdf')
  const [now, reason] = await page.evaluate(async (id) => {
    const { store } = window
    const save = (revision: number) => store.saveEdit(id, revision, { pages: [], items: [], formValues: {}, undo: [], redo: [], pictures: [], sources: [] })
    const backup = await store.readEverything()
    await save(await save(0))
    await store.replaceEverything(backup)
    return [(await store.getDocument(id))!.revision, await window.reasonOf(() => save(2))] as const
  }, id)
  expect(now).toBe(3)
  expect(reason).toBe('changed')
})

test('of two tabs that take a request on at once, one does, and it goes with its document', async ({ page }) => {
  await open(page)
  const said = await page.evaluate(async (bytes) => {
    const { addDocument, deleteDocument, getRequest, listRequests, readEverything, replaceEverything, setSent, takeRequest } = window.store
    const id = '0123456789abcdef0123456789abcdef'
    const file = (turns: number, digest: string) => ({ id, people: [{ name: 'Ann', email: '' }, { name: 'Bob', email: '' }], turns, pdf: new Blob([digest]), digest, here: false })
    const add = () => addDocument('Lease.pdf', new Uint8Array(bytes), 1, file(0, 'a'))
    const documentId = await add()
    const again = await window.reasonOf(add)
    const old = await readEverything()
    const both = await Promise.all(['b', 'c'].map((digest) => window.reasonOf(() => takeRequest({ ...file(1, digest), documentId }, 'a'))))
    await setSent(id, 'a') // of the file from before, so it says nothing of this one
    const kept = await getRequest(id)
    await replaceEverything(old) // from before that turn
    const restored = await getRequest(id)
    await replaceEverything({ ...old, requests: [{ ...file(1, 'c'), documentId }] }) // as far along, another way
    const forked = await getRequest(id)
    await replaceEverything({ ...old, requests: [] }) // from before it was kept
    const without = await getRequest(id)
    await deleteDocument(documentId)
    const gone = await window.reasonOf(() => takeRequest({ ...file(1, 'd'), documentId }, undefined))
    return { again, both, kept, restored, forked, without, gone, left: await listRequests(), documents: (await window.store.listDocuments()).length }
  }, PDF)
  expect(said).toMatchObject({ again: 'changed', both: ['none', 'changed'], kept: { turns: 1, digest: 'b' }, restored: { turns: 1, digest: 'b' }, forked: { digest: 'b' }, without: { digest: 'b' }, gone: 'gone', left: [], documents: 0 })
  expect(said.kept!.sentAt).toBeUndefined()
})

test('a tab with no room is told that another was first', async ({ page }) => {
  await open(page)
  const said = await page.evaluate(async (bytes) => {
    const { addDocument, takeRequest } = window.store
    const file = (digest: string) => ({ id: '0123456789abcdef0123456789abcdef', people: [{ name: 'Ann', email: '' }], turns: 0, pdf: new Blob([digest]), digest, here: false })
    const documentId = await addDocument('Lease.pdf', new Uint8Array(bytes), 1, file('a'))
    navigator.storage.estimate = async () => ({ quota: 1, usage: 1 })
    return Promise.all(['a', 'older'].map((was) => window.reasonOf(() => takeRequest({ ...file('b'), documentId }, was))))
  }, PDF)
  expect(said).toEqual(['no-space', 'changed'])
})

test('a copy has what the document shows, under ids of its own, and nothing of what was undone', async ({ page }) => {
  await open(page)
  const id = await add(page, 'lease.pdf')
  const said = await page.evaluate(async (id) => {
    const { copyDocument, getDocument, getEdit, getSources, saveEdit } = window.store
    const edit = (await getEdit(id))!
    const [first] = await getSources(id)
    const [added, undone] = [{ ...first, id: 'added', name: 'annex.pdf' }, { ...first, id: 'undone', name: 'other.pdf' }]
    const item = (id: string, pictureId: string) => ({ id, pageId: edit.pages[0].pageId, x: 1, y: 1, w: 9, h: 9, rotation: 0, z: 0, type: 'image', props: { pictureId } }) as unknown as (typeof edit.items)[number]
    const revision = await saveEdit(id, edit.revision, {
      ...edit,
      pages: [...edit.pages, { ...edit.pages[0], pageId: 'annex', sourceId: 'added' } as (typeof edit.pages)[number]],
      items: [item('kept', 'logo')],
      formValues: { Name: 'Ann' },
      undo: [[{ before: item('gone', 'signature') }], { pages: [{ before: { ...edit.pages[0], pageId: 'left', sourceId: 'undone' } }] }] as unknown as typeof edit.undo,
      pictures: ['logo', 'signature'].map((picture) => ({ id: picture, documentId: id, png: new Blob([picture]) })),
      sources: [added, undone],
    })
    const stale = await window.reasonOf(() => copyDocument(id, { title: 'Old', people: [] }, revision - 1))
    const copy = await copyDocument(id, { title: 'Copy', people: [], template: true }, revision)
    const [document, sources, again] = [(await getDocument(copy))!, await getSources(copy), (await getEdit(copy))!]
    return {
      stale,
      copy: copy === id,
      title: document.title,
      values: document.formValues,
      base: sources.find((source) => source.id === document.baseId)?.name,
      pages: document.pages.map((page) => 'sourceId' in page && sources.find((source) => source.id === page.sourceId)?.name),
      files: sources.map(({ name }) => name).sort(),
      shared: sources.some((source) => ['added', first.id].includes(source.id)),
      pictures: again.pictures.map(({ id }) => id),
      steps: again.undo.length + again.redo.length,
    }
  }, id)
  expect(said).toEqual({ stale: 'changed', copy: false, title: 'Copy', values: { Name: 'Ann' }, base: 'lease.pdf', pages: [...Array(3).fill('lease.pdf'), 'annex.pdf'], files: ['annex.pdf', 'lease.pdf'], shared: false, pictures: ['logo'], steps: 0 })
})

test('a certificate that another tab has kept under a new passphrase is not replaced unseen', async ({ page }) => {
  await open(page)
  const reasons = await page.evaluate(async () => {
    const { store, reasonOf } = window
    const kept = (nonce: number) => ({ kind: 'imported', fingerprint: 'the same', encryptedKey: { nonce: new Uint8Array([nonce]) } }) as unknown as Parameters<typeof store.replaceCertificate>[0]
    await store.replaceCertificate(kept(1), undefined)
    await store.replaceCertificate(kept(2), kept(1))
    return [await reasonOf(() => store.replaceCertificate(kept(3), kept(1))), await reasonOf(() => store.replaceCertificate(kept(3), kept(2)))]
  })
  expect(reasons).toEqual(['changed', 'none'])
})
