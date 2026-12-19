import { openDB, type DBSchema, type IDBPDatabase, type IDBPObjectStore, type StoreNames } from 'idb'
import type { Item, Step } from '../edit/items'

// The local data model (§8, D11): sources are the files as they came, never changed; a document is what the
// person sees and edits, built from them. Phase 3 adds the signed copy.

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
  items: Item[]
  formValues: Record<string, unknown>
  createdAt: number
  updatedAt: number
  /** A small picture of page 1 for Recent, made the first time the document is shown. */
  thumbnail?: Blob
}

/** A picture placed in a document, never changed. The document has its own copy, so it needs nothing from elsewhere. */
export interface PictureRecord {
  id: string
  documentId: string
  png: Blob
}

/** What can be undone and redone in a document, the latest last. */
interface HistoryRecord {
  documentId: string
  undo: Step[]
  redo: Step[]
}

/** What editing a document changes. */
export interface Edit extends Omit<HistoryRecord, 'documentId'> {
  items: Item[]
  pictures: PictureRecord[]
}

interface Schema extends DBSchema {
  sources: { key: string; value: SourceRecord; indexes: { documentId: string } }
  documents: { key: string; value: DocumentRecord; indexes: { updatedAt: number } }
  history: { key: string; value: HistoryRecord }
  pictures: { key: [documentId: string, id: string]; value: PictureRecord }
}

/** Why something couldn't be stored or read. The UI chooses the words. */
export class StoreError extends Error {
  readonly reason: 'no-space' | 'unavailable' | 'outdated' | 'changed' | 'gone'

  constructor(reason: StoreError['reason'], options?: ErrorOptions) {
    super(`Local storage failed: ${reason}`, options)
    this.name = 'StoreError'
    this.reason = reason
  }
}

const NAME = 'openink'
const VERSION = 2

type Documents = Pick<IDBPObjectStore<Schema, StoreNames<Schema>[], 'documents', 'readwrite'>, 'index'>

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
      if (oldVersion < 2) {
        db.createObjectStore('history', { keyPath: 'documentId' })
        db.createObjectStore('pictures', { keyPath: ['documentId', 'id'] })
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

// All of a transaction's writes or none: one that is refused as it is asked for doesn't take back the others by itself.
async function commit(tx: { abort(): void; done: Promise<void> }, writes: (() => Promise<unknown>)[]) {
  try {
    await Promise.all([...writes.map(async (write) => write()), tx.done])
  } catch (error) {
    try {
      tx.abort()
    } catch {
      // The browser has already.
    }
    await tx.done.catch(() => {})
    throw isQuotaError(error) ? new StoreError('no-space', { cause: error }) : error
  }
}

// Later than every stored change, even one made in the same millisecond or in another tab, so Recent's order is exact.
async function nextTime(documents: Documents) {
  const latest = await documents.index('updatedAt').openKeyCursor(null, 'prev')
  return Math.max(Date.now(), (latest?.key ?? 0) + 1)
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
  const now = await nextTime(tx.objectStore('documents'))
  const source = { id: sourceId, documentId: id, bytes: new Blob([bytes], { type: 'application/pdf' }), name, pageCount }
  const document = { id, title: titleFrom(name), revision: 0, pages, items: [], formValues: {}, createdAt: now, updatedAt: now }
  await commit(tx, [() => tx.objectStore('sources').add(source), () => tx.objectStore('documents').add(document)])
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

// Every picture of one document: its id, then anything.
const picturesOf = (documentId: string) => IDBKeyRange.bound([documentId], [documentId, []])

/** What has been placed in a document, its undo history and its revision, all from the same moment. */
export async function getEdit(documentId: string): Promise<(Edit & { revision: number }) | undefined> {
  const tx = (await database()).transaction(['documents', 'history', 'pictures'])
  const [document, history, pictures] = await Promise.all([
    tx.objectStore('documents').get(documentId),
    tx.objectStore('history').get(documentId),
    tx.objectStore('pictures').getAll(picturesOf(documentId)),
  ])
  if (!document) return undefined
  const { items, revision } = document
  return { items, revision, undo: history?.undo ?? [], redo: history?.redo ?? [], pictures }
}

/**
 * Commits a change to a document: its items, its history and any new pictures, in one transaction, and returns the new
 * revision. Nothing is written when the stored revision isn't `revision`, as another tab changed it meanwhile (D35).
 */
export async function saveEdit(documentId: string, revision: number, edit: Edit): Promise<number> {
  const { items, undo, redo, pictures } = edit
  const tx = (await database()).transaction(['documents', 'history', 'pictures'], 'readwrite')
  const documents = tx.objectStore('documents')
  const document = await documents.get(documentId)
  if (document?.revision !== revision) {
    await tx.done
    throw new StoreError(document ? 'changed' : 'gone')
  }
  const updatedAt = await nextTime(documents)
  await commit(tx, [
    () => documents.put({ ...document, items, revision: revision + 1, updatedAt }),
    () => tx.objectStore('history').put({ documentId, undo, redo }),
    ...pictures.map((picture) => () => tx.objectStore('pictures').put(picture)),
  ])
  return revision + 1
}

/** Keeps the Recent picture. It isn't a change to the document, so the revision and the time stay as they are. */
export async function setThumbnail(id: string, thumbnail: Blob): Promise<void> {
  const tx = (await database()).transaction('documents', 'readwrite')
  const document = await tx.store.get(id)
  if (document) await tx.store.put({ ...document, thumbnail })
  await tx.done
}

/** Deletes a document together with its sources, its history and its pictures. */
export async function deleteDocument(id: string): Promise<void> {
  const tx = (await database()).transaction(['sources', 'documents', 'history', 'pictures'], 'readwrite')
  const sources = tx.objectStore('sources')
  const keys = await sources.index('documentId').getAllKeys(id)
  await Promise.all([
    ...keys.map((key) => sources.delete(key)),
    tx.objectStore('documents').delete(id),
    tx.objectStore('history').delete(id),
    tx.objectStore('pictures').delete(picturesOf(id)),
    tx.done,
  ])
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

const unfinished = new Map<() => Promise<boolean>, () => void>()

/**
 * Has finishAndClose run `finish`, which lets nothing change any more, saves what isn't saved yet, and says whether it
 * could. When anything couldn't be, the storage stays open and `carryOn` lets changes go on. Returns how to take it back.
 */
export function beforeClosing(finish: () => Promise<boolean>, carryOn: () => void) {
  unfinished.set(finish, carryOn)
  return () => void unfinished.delete(finish)
}

let closing: Promise<boolean> | undefined

/**
 * Before switching to a new version (D31): has every change saved, waits for the writes, then closes for good. False,
 * with the storage still open, when a change couldn't be saved: the new version must wait, or the change is lost.
 */
export const finishAndClose = () => (closing ??= finishWrites())

async function finishWrites() {
  const saved = await Promise.all([...unfinished.keys()].map((finish) => finish()))
  if (saved.includes(false)) {
    closing = undefined
    for (const carryOn of unfinished.values()) carryOn()
    return false
  }
  const current = await opening?.catch(() => undefined)
  retire()
  if (!current) return true
  // It needs every store to itself, so it runs only once the writes before it are done.
  await current.transaction(current.objectStoreNames, 'readwrite').objectStore('documents').count()
  current.close()
  return true
}
