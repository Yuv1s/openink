import { openDB, type DBSchema, type IDBPDatabase } from 'idb'

// The local data model (§8, D11): sources are the files as they came, never changed; a document is what the
// person sees and edits, built from them. Phase 2 adds items and history, Phase 3 the signed copy.

/** One page in display order (D10). */
export interface PageRecord {
  pageId: string
  sourceId: string
  sourceIndex: number // 0-based, in the source
  rotation: 0 | 90 | 180 | 270
}

/** A file as it was dropped: the original, or one merged in later. */
export interface SourceRecord {
  id: string
  documentId: string
  bytes: Blob
  name: string
  pageCount: number
}

export interface DocumentRecord {
  id: string
  title: string
  revision: number // +1 per committed change
  pages: PageRecord[]
  items: unknown[] // Phase 2 gives these their type
  formValues: Record<string, unknown>
  createdAt: number
  updatedAt: number
  /** A small picture of page 1 for Recent, made the first time the document is shown. */
  thumbnail?: Blob
}

interface Schema extends DBSchema {
  sources: { key: string; value: SourceRecord; indexes: { documentId: string } }
  documents: { key: string; value: DocumentRecord; indexes: { updatedAt: number } }
}

/** Why something couldn't be stored or read. The UI chooses the words. */
export class StoreError extends Error {
  readonly reason: 'no-space' | 'unavailable' | 'outdated'

  constructor(reason: StoreError['reason'], options?: ErrorOptions) {
    super(`Local storage failed: ${reason}`, options)
    this.name = 'StoreError'
    this.reason = reason
  }
}

const NAME = 'openink'
const VERSION = 1

let opening: Promise<IDBPDatabase<Schema>> | undefined

// From here on every call fails with 'outdated', until the page loads again.
function retire() {
  opening = Promise.reject(new StoreError('outdated'))
  opening.catch(() => {})
}

function database(): Promise<IDBPDatabase<Schema>> {
  opening ??= openDB<Schema>(NAME, VERSION, {
    // Each step runs once, in order, from whatever version this device has (D14).
    upgrade(db, oldVersion) {
      if (oldVersion < 1) {
        db.createObjectStore('sources', { keyPath: 'id' }).createIndex('documentId', 'documentId')
        db.createObjectStore('documents', { keyPath: 'id' }).createIndex('updatedAt', 'updatedAt')
      }
    },
    // A newer OpenInk in another tab is upgrading the data: let it.
    blocking(_current, _blocked, event) {
      ;(event.target as IDBDatabase).close()
      retire()
    },
    // The browser closed it (storage cleared, or the disk went away): open again next time.
    terminated() {
      opening = undefined
    },
  }).catch((error: unknown) => {
    opening = undefined
    throw new StoreError(error instanceof DOMException && error.name === 'VersionError' ? 'outdated' : 'unavailable', {
      cause: error,
    })
  })
  return opening
}

const isQuotaError = (error: unknown) => error instanceof DOMException && error.name === 'QuotaExceededError'

// A refusal from the browser is an answer; an estimate that fails is not, so it lets the write decide (§ failing safe).
async function checkSpace(bytes: number) {
  const estimate = await navigator.storage?.estimate?.().catch(() => undefined)
  if (estimate?.quota !== undefined && (estimate.usage ?? 0) + bytes > estimate.quota) throw new StoreError('no-space')
}

/** The file name without its .pdf, as the document's title. */
export const titleFrom = (fileName: string) => fileName.replace(/\.pdf$/i, '').trim() || 'Untitled'

/**
 * Stores a new document and its source in one transaction, and returns the document's id. `bytes` must be the
 * exact bytes that were checked, so what is kept is what was opened. Throws StoreError('no-space') when the
 * device has no room.
 */
export async function addDocument(name: string, bytes: Uint8Array<ArrayBuffer>, pageCount: number): Promise<string> {
  await checkSpace(bytes.byteLength)
  const db = await database()
  const id = crypto.randomUUID()
  const sourceId = crypto.randomUUID()
  const pages = Array.from({ length: pageCount }, (_, sourceIndex): PageRecord => {
    return { pageId: crypto.randomUUID(), sourceId, sourceIndex, rotation: 0 }
  })
  const tx = db.transaction(['sources', 'documents'], 'readwrite')
  try {
    // Later than every stored change, even one made in the same millisecond or in another tab, so Recent's order is exact.
    const latest = await tx.objectStore('documents').index('updatedAt').openKeyCursor(null, 'prev')
    const now = Math.max(Date.now(), (latest?.key ?? 0) + 1)
    await Promise.all([
      tx.objectStore('sources').add({ id: sourceId, documentId: id, bytes: new Blob([bytes], { type: 'application/pdf' }), name, pageCount }),
      tx.objectStore('documents').add({ id, title: titleFrom(name), revision: 0, pages, items: [], formValues: {}, createdAt: now, updatedAt: now }),
      tx.done,
    ])
  } catch (error) {
    throw isQuotaError(error) ? new StoreError('no-space', { cause: error }) : error
  }
  asking = requestPersistence() // with the first document (D12), and again with each until the browser agrees
  return id
}

/** Every document, the most recently changed first. */
export async function listDocuments(): Promise<DocumentRecord[]> {
  return (await (await database()).getAllFromIndex('documents', 'updatedAt')).reverse()
}

export async function getDocument(id: string): Promise<DocumentRecord | undefined> {
  return (await database()).get('documents', id)
}

export async function getSources(documentId: string): Promise<SourceRecord[]> {
  return (await database()).getAllFromIndex('sources', 'documentId', documentId)
}

/** Keeps the Recent picture. It isn't a change to the document, so the revision and the time stay as they are. */
export async function setThumbnail(id: string, thumbnail: Blob): Promise<void> {
  const tx = (await database()).transaction('documents', 'readwrite')
  const document = await tx.store.get(id)
  if (document) await tx.store.put({ ...document, thumbnail })
  await tx.done
}

/** Deletes a document and its sources together. */
export async function deleteDocument(id: string): Promise<void> {
  const tx = (await database()).transaction(['sources', 'documents'], 'readwrite')
  const sources = tx.objectStore('sources')
  const keys = await sources.index('documentId').getAllKeys(id)
  await Promise.all([...keys.map((key) => sources.delete(key)), tx.objectStore('documents').delete(id), tx.done])
}

/**
 * Asks the browser not to clear OpenInk's data when space runs low (D12). True when it agreed, false when it
 * refused, undefined when this browser can't say, in which case the UI says nothing.
 */
export async function requestPersistence(): Promise<boolean | undefined> {
  const storage = navigator.storage
  if (!storage?.persist || !storage.persisted) return undefined
  try {
    return (await storage.persisted()) || (await storage.persist())
  } catch {
    return undefined
  }
}

let asking: Promise<unknown> | undefined

/** Whether the browser has agreed to keep the data, without asking. Undefined when it can't say. */
export async function isPersisted(): Promise<boolean | undefined> {
  await asking // an import may have asked just now, and a person may be answering
  return navigator.storage?.persisted?.().catch(() => undefined)
}

let closing: Promise<void> | undefined

/** Before switching to a new version (D31): waits for every write already begun, then closes the storage for good. */
export const finishAndClose = () => (closing ??= finishWrites())

async function finishWrites() {
  const current = await opening?.catch(() => undefined)
  retire()
  if (!current) return
  // It needs every store to itself, so it runs only once the writes before it are done.
  await current.transaction(current.objectStoreNames, 'readwrite').objectStore('documents').count()
  current.close()
}
