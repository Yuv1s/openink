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
  expect(document!.pages.map((page) => [page.sourceId, page.sourceIndex, page.rotation])).toEqual([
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
  expect(await page.evaluate(() => window.counts())).toEqual({ sources: 0, documents: 0 })

  // The estimate is wrong, and the browser refuses the write.
  await page.evaluate(() => {
    navigator.storage.estimate = async () => ({ usage: 0, quota: 1e12 })
  })
  expect(await reason()).toBe('no-space')
  expect(await page.evaluate(() => window.counts())).toEqual({ sources: 0, documents: 0 }) // nothing half-written

  // An estimate that fails is no answer: the write decides, and here it succeeds.
  await cdp.send('Storage.overrideQuotaForOrigin', { origin })
  await page.evaluate(() => {
    navigator.storage.estimate = async () => Promise.reject(new Error('unavailable'))
  })
  expect(await reason()).toBe('none')
  expect(await page.evaluate(() => window.counts())).toEqual({ sources: 1, documents: 1 })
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
  expect(await page.evaluate(() => window.counts())).toEqual({ sources: 1, documents: 1 })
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
        const request = indexedDB.open('openink', 2)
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
