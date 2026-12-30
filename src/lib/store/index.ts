import { deleteDB, openDB, type DBSchema, type IDBPDatabase, type IDBPObjectStore, type StoreNames } from 'idb'
import { samePages } from '../edit/pages'
import { today } from '../link/code'
import type { Asking, Item, ProfileField, SignatureKind, Step } from '../edit/items'
import type { DateFormat } from '../edit/text'

// The local data model (§8, D11): sources are the files as they came, never changed; a document is what the
// person sees and edits, built from them, and the signed copy is made from that.

/** One page in display order (D10): one of a source's, or an empty one, in points. What it holds never changes, only how it is turned. */
export type PageRecord = {
  pageId: string
  /** How far it was turned here, on top of how it came. */
  rotation: 0 | 90 | 180 | 270
} & ({ sourceId: string; /** 0-based, in the source. */ sourceIndex: number } | { width: number; height: number })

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
  /** The file it started as, once another was added to it. That one gives everything that isn't on a page. */
  baseId?: string
  items: Item[]
  /** What was filled in on the PDF's own form, by the field's whole name. The others are as the file has them (D70). */
  formValues: Record<string, string>
  /** Who is asked to sign it, in that order, once somebody is. */
  people?: readonly Asking[]
  /** It is only there to be copied: its people are roles. */
  template?: true
  createdAt: number
  updatedAt: number
  /** A small picture of page 1 for Recent, made the first time the document is shown. */
  thumbnail?: Blob
  /** The last finished copy. The document is signed as long as nothing changed since: see isSigned. */
  signed?: SignedCopy
}

export interface SignedCopy {
  /** The document's revision that it was made from. */
  revision: number
  /** 16 random bytes: the ID its lines start with, whole in its digital signature (D22). */
  sessionId: Uint8Array
  /** Left out when the source has a password, as the copy hasn't (D32). */
  pdf?: Blob
  /** What the copy leaves out. */
  removed: readonly string[]
  /** What the person chose, which finishing again has to match to give the same copy. */
  signer: string
  location: string
  flatten: boolean
  keepFiles: boolean
  /** The certificate that sealed it, if one did. */
  fingerprint?: string
  createdAt: number
}

/** A PDF that asks people to sign, as it was last accepted. Its document is what Home shows (BUILDPLAN §11). */
export interface RequestRecord {
  /** The request's own, the same on every device. */
  id: string
  documentId: string
  people: readonly { name: string; email: string }[]
  /** How many of them have signed. */
  turns: number
  pdf: Blob
  /** SHA-256 of `pdf`, in hex. */
  digest: string
  /** It was made or last signed on this device, or goes round by a link, so it goes on from here. */
  here: boolean
  /** When it was sent on from here, as far as OpenInk can tell. */
  sentAt?: number
}

interface AnyLink {
  /** What it is called at the link server. */
  address: string
  requestId: string
  /** The last day it works, in days since 1970 (UTC). */
  endDay: number
  /** Only on the device that made it, which alone can stop it. */
  owner?: string
}

/** A link that a request goes round by (BUILDPLAN §11, Phase 8). */
export interface OpenLink extends AnyLink {
  state: 'making' | 'live' | 'broken'
  code: string
  /** What the server is shown to read it, and to stop it too. */
  reader: string
  /** SHA-256 of the PDF it was made with, in hex. */
  digest: string
  /** How many had signed that PDF. */
  first: number
  /** How many turns the server is known to have. */
  sent: number
  /** Of one that was opened, how many turns the person agreed to have in it. */
  due?: number
  /** When it was made here, or last opened. */
  at: number
}

/** One that has to go, until the server says it is gone. This is all that stopping takes, and nothing here opens the file. */
export interface StoppingLink extends AnyLink {
  state: 'stopping'
  reader: string
  owner: string
}

export type LinkRecord = OpenLink | StoppingLink | (AnyLink & { state: 'ended'; at: number })
/** One that was made here. */
export type MadeLink = OpenLink & { owner: string }

/** A document as it is listed: whether its signed copy has a file, which only getDocument reads. */
export interface ListedDocument extends Omit<DocumentRecord, 'signed'> {
  signed?: Omit<SignedCopy, 'pdf'> & { pdf?: true }
}

/** A request as it is listed. Only getRequest and getRequestOf read its file. */
export type ListedRequest = Omit<RequestRecord, 'pdf'>

/** Whether the finished copy is of the document as it is now (D11). */
export const isSigned = ({ revision, signed }: { revision: number; signed?: { revision: number } }) => signed?.revision === revision

interface AnyCertificate {
  name: string
  email: string
  /** DER. */
  certificate: Uint8Array
  /** SHA-256 of the certificate, in hex. */
  fingerprint: string
}

/** The free one that OpenInk makes (D3, D6). */
export interface OwnCertificate extends AnyCertificate {
  kind: 'self'
  signingKey: CryptoKey
  /** Opens `encryptedKey`, the PKCS#8 private key, which is only for making a backup. */
  deviceKey: CryptoKey
  encryptedKey: { nonce: Uint8Array; ciphertext: ArrayBuffer }
}

/** One the person brought, whose key only their passphrase opens (D6, D17). Its email can be empty. */
export interface BroughtCertificate extends AnyCertificate {
  kind: 'imported'
  /** DER: who issued it, who issued that, and so on. */
  issuers: Uint8Array[]
  issuer?: string
  /** In milliseconds. */
  validTo: number
  algorithm: RsaHashedImportParams | EcKeyImportParams
  /** The PKCS#8 private key. */
  encryptedKey: { salt: Uint8Array<ArrayBuffer>; nonce: Uint8Array<ArrayBuffer>; ciphertext: ArrayBuffer }
}

/** The certificate this device signs with. */
export type CertificateRecord = OwnCertificate | BroughtCertificate

/** A picture placed in a document, never changed. The document has its own copy, so it needs nothing from elsewhere. */
export interface PictureRecord {
  id: string
  documentId: string
  png: Blob
}

/** What can be undone and redone in a document, the latest last. */
export interface HistoryRecord {
  documentId: string
  undo: Step[]
  redo: Step[]
}

/** What editing a document changes. */
export interface Edit extends Omit<HistoryRecord, 'documentId'> {
  pages: PageRecord[]
  items: Item[]
  formValues: Record<string, string>
  /** Left out, they stay as they are. */
  people?: readonly Asking[]
  pictures: PictureRecord[]
  /** Files that were added. */
  sources: SourceRecord[]
}

/** A signature or a set of initials kept to be used again (S3). What is placed in a document is the document's own copy. */
export interface SignatureRecord {
  id: string
  kind: SignatureKind
  source: 'draw' | 'type' | 'upload'
  /** The one colour it is in. */
  ink: string
  png: Blob
  /** The size it goes on a page at, in points. */
  width: number
  height: number
  /** What its tool places. One of each kind is, as long as there is any. */
  isDefault: boolean
  createdAt: number
}

/** One just made, which may or may not be kept. */
export type NewSignature = Omit<SignatureRecord, 'isDefault' | 'createdAt'>

/** What the person said about themselves. `name` is there once they were asked for it, even if they said nothing. */
export interface Profile extends Partial<Record<ProfileField, string>> {
  initials?: string
  /** The one last chosen, which the next date starts with. */
  dateFormat?: DateFormat
  /** The color of what is placed next. */
  ink?: string
  /** Whether these start on, which they do until the person says otherwise. */
  idLine?: boolean
  flatten?: boolean
  snap?: boolean
}

/** A file as it is stored. Safari can lose a stored Blob once its record is written again, but no bytes (D88). */
interface Kept {
  bytes: Uint8Array<ArrayBuffer>
  type: string
}

/** A record as it is stored. Its files are Blobs until `move` has got to it, when it is from before version 8. */
type Stored<T> = { [Field in keyof T]: NonNullable<T[Field]> extends Blob ? Kept | Blob : T[Field] }
/** `true` is for a file that is in `files`. */
type StoredDocument = Stored<Omit<DocumentRecord, 'signed'>> & { signed?: Omit<SignedCopy, 'pdf'> & { pdf?: true | Blob } }

/** Where a record from before version 8 has a Blob. A document's signed copy may have one too. */
const BLOB_IN = { sources: 'bytes', documents: 'thumbnail', pictures: 'png', signatures: 'png' } as const
type OldStore = keyof typeof BLOB_IN
type OldRecord = { [Field in (typeof BLOB_IN)[OldStore]]?: Kept | Blob } & Pick<StoredDocument, 'signed'>

interface Schema extends DBSchema {
  sources: { key: string; value: Stored<SourceRecord>; indexes: { documentId: string } }
  documents: { key: string; value: StoredDocument; indexes: { updatedAt: number } }
  history: { key: string; value: HistoryRecord }
  pictures: { key: [documentId: string, id: string]; value: Stored<PictureRecord> }
  signatures: { key: string; value: Stored<SignatureRecord> }
  profile: { key: 'me'; value: Profile }
  certificate: { key: 'me'; value: CertificateRecord }
  requests: { key: string; value: ListedRequest; indexes: { documentId: string } }
  /** Apart from their requests, so that taking a turn can't undo a change of a link, and the other way round. No backup has them. */
  links: { key: string; value: LinkRecord; indexes: { requestId: string } }
  /** The PDFs of signed copies and of requests. Apart, so that a list or a change of their records doesn't load them. */
  files: { key: [of: 'signed' | 'request', id: string]; value: Kept }
  /** The records that may still hold a Blob. */
  blobs: { key: [name: OldStore, key: string | [string, string]]; value: true }
}

/** Why something couldn't be stored or read. The UI chooses the words. */
export class StoreError extends Error {
  readonly reason: 'no-space' | 'unavailable' | 'outdated' | 'changed' | 'gone' | 'too-many'

  constructor(reason: StoreError['reason'], options?: ErrorOptions) {
    super(`Local storage failed: ${reason}`, options)
    this.name = 'StoreError'
    this.reason = reason
  }
}

const NAME = 'openink'
export const VERSION = 9

type Documents = Pick<IDBPObjectStore<Schema, StoreNames<Schema>[], 'documents', 'readwrite'>, 'index'>

let opening: Promise<IDBPDatabase<Schema>> | undefined

/** All that OpenInk keeps on this device, but for the links. */
export interface Everything {
  sources: SourceRecord[]
  documents: DocumentRecord[]
  history: HistoryRecord[]
  pictures: PictureRecord[]
  signatures: SignatureRecord[]
  requests: RequestRecord[]
  profile?: Profile
  certificate?: CertificateRecord
}

// Tells the other tabs that all of it was replaced or deleted. One that never opened the storage, as while a PDF is checked, hears of it only here.
const replaced = new BroadcastChannel('openink-replaced')
replaced.addEventListener('message', startOver)

// From here on every call fails with 'outdated', until the page loads again.
function retire() {
  opening = Promise.reject(new StoreError('outdated'))
  opening.catch(() => {})
}

let gone = false
/** Whether another tab has deleted or replaced everything. There is nothing left to save then, and this page is about to load again. */
export const isGone = () => gone

// So nothing of what was there may stay on the screen or in memory.
function startOver() {
  gone = true
  retire()
  location.reload()
}

function database(): Promise<IDBPDatabase<Schema>> {
  if (opening) return opening
  opening = openDB<Schema>(NAME, VERSION, {
    // Each step runs once, in order, from whatever version this device has (D14).
    async upgrade(db, oldVersion, _newVersion, tx) {
      if (oldVersion < 1) {
        db.createObjectStore('sources', { keyPath: 'id' }).createIndex('documentId', 'documentId')
        db.createObjectStore('documents', { keyPath: 'id' }).createIndex('updatedAt', 'updatedAt')
      }
      if (oldVersion < 2) {
        db.createObjectStore('history', { keyPath: 'documentId' })
        db.createObjectStore('pictures', { keyPath: ['documentId', 'id'] })
      }
      if (oldVersion < 3) {
        db.createObjectStore('signatures', { keyPath: 'id' })
        db.createObjectStore('profile')
      }
      if (oldVersion < 4) db.createObjectStore('certificate')
      // 5 to 7 change nothing here: they keep an OpenInk that takes pages to be as they came, or all from one file, away from others (D68, D69), and one that knows no filled-in fields, which it would lose (D70).
      if (oldVersion < 8) {
        db.createObjectStore('requests', { keyPath: 'id' }).createIndex('documentId', 'documentId')
        db.createObjectStore('files')
        const blobs = db.createObjectStore('blobs')
        for (const name of Object.keys(BLOB_IN) as OldStore[]) for (const key of await tx.objectStore(name).getAllKeys()) await blobs.put(true, [name, key])
      }
      if (oldVersion < 9) db.createObjectStore('links', { keyPath: 'address' }).createIndex('requestId', 'requestId')
    },
    // A newer OpenInk in another tab is upgrading the data: let it.
    blocking(_current, wanted, event) {
      ;(event.target as IDBDatabase).close()
      retire()
      if (wanted === null) startOver()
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
  settle().catch(() => {}) // in the background
  return opening
}

const isQuotaError = (error: unknown) => error instanceof DOMException && error.name === 'QuotaExceededError'

// A refusal from the browser is an answer; an estimate that fails is not, so it lets the write decide (§ failing safe).
async function checkSpace(bytes: number) {
  const estimate = await navigator.storage?.estimate?.().catch(() => undefined)
  if (estimate?.quota !== undefined && (estimate.usage ?? 0) + bytes > estimate.quota) throw new StoreError('no-space')
}

// All of a transaction's writes or none: one that is refused as it is asked for doesn't take back the others by itself.
// Called off before they are all in, it is none.
async function commit(tx: { abort(): void; done: Promise<void> }, writes: (() => Promise<unknown>)[], signal?: AbortSignal) {
  const undo = () => {
    try {
      tx.abort()
    } catch {
      // The browser has already, or it is all in.
    }
  }
  signal?.addEventListener('abort', undo)
  try {
    signal?.throwIfAborted()
    await Promise.all([...writes.map(async (write) => write()), tx.done])
  } catch (error) {
    undo()
    await tx.done.catch(() => {})
    throw isQuotaError(error) ? new StoreError('no-space', { cause: error }) : error
  } finally {
    signal?.removeEventListener('abort', undo)
  }
}

// A file as it is stored. It is made before the transaction that writes it, which would end while a Blob is read.
const kept = async (file: Blob): Promise<Kept> => ({ bytes: new Uint8Array(await file.arrayBuffer()), type: file.type })
const keptPng = async <T extends { png: Blob }>(record: T) => ({ ...record, png: await kept(record.png) })
const keptSource = async (source: SourceRecord) => ({ ...source, bytes: await kept(source.bytes) })
const keptRequest = async <T extends { pdf: Blob }>({ pdf, ...request }: T) => ({ request, pdf: await kept(pdf) })

const blobOf = (file: Kept | Blob) => (file instanceof Blob ? file : new Blob([file.bytes], { type: file.type }))

/**
 * A stored file as it is given. One that is still a Blob is read at once, as Safari can't any more after `move` has written
 * its record. When that was just now, `again` finds the bytes. One that can't be read at all is given as it is.
 */
const opened = async (file: Kept | Blob, again: () => Promise<Kept | Blob | undefined>) =>
  blobOf(file instanceof Blob ? ((await kept(file).catch(again)) ?? file) : file)

/**
 * Moves the Blobs that were stored before version 8, of these records or of all: in the background once the storage is
 * open, and before a record is written again, as Safari can lose a Blob that is (D88). One that can't be read waits for
 * the next visit.
 */
async function settle(which?: Schema['blobs']['key'] | IDBKeyRange) {
  const db = await database()
  for (const at of await db.getAllKeys('blobs', which)) await move(db, at).catch(() => {})
}

// All Blobs of one record, or none. Only what still is one is replaced, as the record may have been moved, changed or deleted since it was read, here or in another tab.
async function move(db: IDBPDatabase<Schema>, [name, key]: Schema['blobs']['key']) {
  const field = BLOB_IN[name]
  const before: OldRecord = (await db.get(name, key)) ?? {}
  const file = before[field] instanceof Blob && (await kept(before[field]))
  const pdf = before.signed?.pdf instanceof Blob && (await kept(before.signed.pdf))
  const tx = db.transaction([name, 'files', 'blobs'], 'readwrite')
  const record = await tx.objectStore(name).get(key)
  const now: OldRecord = record ?? {}
  const writes: (() => Promise<unknown>)[] = [() => tx.objectStore('blobs').delete([name, key])]
  if (record && (now[field] instanceof Blob || now.signed?.pdf instanceof Blob)) writes.push(() => tx.objectStore(name).put(record))
  if (file && now[field] instanceof Blob) now[field] = file
  if (pdf && now.signed?.pdf instanceof Blob) {
    now.signed.pdf = true
    writes.push(() => tx.objectStore('files').put(pdf, ['signed', key as string]))
  }
  await commit(tx, writes)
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
 * device has no room, and StoreError('changed') when the `request` it holds is here already, as another tab was first.
 */
export async function addDocument(name: string, bytes: Uint8Array<ArrayBuffer>, pageCount: number, request?: Omit<RequestRecord, 'documentId'>): Promise<string> {
  await checkSpace(bytes.byteLength + (request?.pdf.size ?? 0))
  const asked = request && (await keptRequest(request))
  const db = await database()
  const id = crypto.randomUUID()
  const sourceId = crypto.randomUUID()
  const pages = Array.from({ length: pageCount }, (_, sourceIndex): PageRecord => {
    return { pageId: crypto.randomUUID(), sourceId, sourceIndex, rotation: 0 }
  })
  const tx = db.transaction(['sources', 'documents', 'requests', 'files'], 'readwrite')
  if (request && (await tx.objectStore('requests').getKey(request.id))) {
    await tx.done
    throw new StoreError('changed')
  }
  const now = await nextTime(tx.objectStore('documents'))
  const source = { id: sourceId, documentId: id, bytes: { bytes, type: 'application/pdf' }, name, pageCount }
  const document = { id, title: titleFrom(name), revision: 0, pages, items: [], formValues: {}, createdAt: now, updatedAt: now }
  await commit(tx, [
    () => tx.objectStore('sources').add(source),
    () => tx.objectStore('documents').add(document),
    ...(asked ? [() => tx.objectStore('requests').add({ ...asked.request, documentId: id }), () => tx.objectStore('files').put(asked.pdf, ['request', asked.request.id])] : []),
  ])
  asking = requestPersistence() // with the first document (D12), and again with each until the browser agrees
  return id
}

/**
 * Copies a document as it is stored, for other people: a template made of it, or a document made of a template. The
 * copy has ids of its own, and neither its history nor its signed copy. With a `revision`, only when it is still at that.
 */
export async function copyDocument(id: string, change: Pick<DocumentRecord, 'title' | 'people' | 'template'>, revision?: number): Promise<string> {
  await settle(['documents', id])
  await settle(IDBKeyRange.bound(['pictures', [id]], ['pictures', [id, []]]))
  for (const source of await (await database()).getAllKeysFromIndex('sources', 'documentId', id)) await settle(['sources', source])
  const tx = (await database()).transaction(['documents', 'sources', 'pictures'], 'readwrite')
  const documents = tx.objectStore('documents')
  const [document, sources, pictures] = await Promise.all([
    documents.get(id),
    tx.objectStore('sources').index('documentId').getAll(id),
    tx.objectStore('pictures').getAll(picturesOf(id)),
  ])
  if (!document || (revision !== undefined && document.revision !== revision)) {
    await tx.done
    throw new StoreError(document ? 'changed' : 'gone')
  }
  const now = await nextTime(documents)
  const documentId = crypto.randomUUID()
  const files = new Map(sources.map((source) => [source.id, crypto.randomUUID() as string]))
  // Not one that was deleted and is kept for undo, which the copy hasn't.
  const shown = new Set(document.items.flatMap(({ props }) => ('pictureId' in props ? [props.pictureId] : [])))
  const { pages, items, formValues, baseId, thumbnail } = document
  const copy = {
    ...change,
    id: documentId,
    revision: 0,
    pages: pages.map((page) => ('sourceId' in page ? { ...page, sourceId: files.get(page.sourceId)! } : page)),
    ...(baseId !== undefined && { baseId: files.get(baseId)! }),
    items,
    formValues,
    createdAt: now,
    updatedAt: now,
    ...(!(thumbnail instanceof Blob) && { thumbnail }),
  }
  // One that is still a Blob can't be read, so it can't be copied either.
  const moved = (file: Kept | Blob) => {
    if (file instanceof Blob) throw new Error("A file of this document can't be read")
    return file
  }
  // Only those with a page in it: the others were kept for undo, which it hasn't.
  const used = new Set([baseId, ...filesIn(pages)])
  await commit(tx, [
    () => documents.add(copy),
    ...sources.filter((source) => sources.length === 1 || used.has(source.id)).map((source) => () => tx.objectStore('sources').add({ ...source, id: files.get(source.id)!, documentId, bytes: moved(source.bytes) })),
    ...pictures.filter(({ id }) => shown.has(id)).map((picture) => () => tx.objectStore('pictures').add({ ...picture, documentId, png: moved(picture.png) })),
  ])
  return documentId
}

/** Every document, the most recently changed first. */
export async function listDocuments(): Promise<ListedDocument[]> {
  const db = await database()
  return Promise.all((await db.getAllFromIndex('documents', 'updatedAt')).reverse().map((document) => listed(db, document)))
}

const listed = async (db: IDBPDatabase<Schema>, document: StoredDocument): Promise<ListedDocument> => {
  const { id, thumbnail, signed } = document
  return {
    ...document,
    thumbnail: thumbnail && (await opened(thumbnail, async () => (await db.get('documents', id))?.thumbnail)),
    signed: signed && { ...signed, pdf: signed.pdf && true },
  }
}

export async function getDocument(id: string): Promise<DocumentRecord | undefined> {
  const db = await database()
  const tx = db.transaction(['documents', 'files'])
  const document = await tx.objectStore('documents').get(id)
  if (!document) return undefined
  const { signed } = document
  const file = signed?.pdf === true ? await tx.objectStore('files').get(['signed', id]) : signed?.pdf
  const pdf = signed?.pdf && (await opened(file!, () => db.get('files', ['signed', id])))
  return { ...(await listed(db, document)), signed: signed && { ...signed, pdf } }
}

export async function getSources(documentId: string): Promise<SourceRecord[]> {
  const db = await database()
  const sources = await db.getAllFromIndex('sources', 'documentId', documentId)
  return Promise.all(sources.map(async (source) => ({ ...source, bytes: await opened(source.bytes, async () => (await db.get('sources', source.id))?.bytes) })))
}

// Every picture of one document: its id, then anything.
const picturesOf = (documentId: string) => IDBKeyRange.bound([documentId], [documentId, []])

/** The pages of a document, what has been placed on them, its undo history and its revision, all from the same moment. */
export async function getEdit(documentId: string): Promise<(Omit<Edit, 'sources'> & { revision: number }) | undefined> {
  const db = await database()
  const tx = db.transaction(['documents', 'history', 'pictures'])
  const [document, history, stored] = await Promise.all([
    tx.objectStore('documents').get(documentId),
    tx.objectStore('history').get(documentId),
    tx.objectStore('pictures').getAll(picturesOf(documentId)),
  ])
  if (!document) return undefined
  const pictures = await Promise.all(stored.map(async (picture) => ({ ...picture, png: await opened(picture.png, async () => (await db.get('pictures', [documentId, picture.id]))?.png) })))
  const { pages, items, formValues, people, revision } = document
  return { pages, items, formValues, people, revision, undo: history?.undo ?? [], redo: history?.redo ?? [], pictures }
}

/**
 * Commits a change to a document: its pages, its items, its form's values, its history and any new pictures and files, in one transaction, and
 * returns the new revision. An added file that no page has any more, also not one that undo or redo brings back, goes. Nothing is written when the stored revision isn't `revision`, as another tab changed it meanwhile (D35).
 */
export async function saveEdit(documentId: string, revision: number, edit: Edit): Promise<number> {
  const { pages, items, formValues, people, undo, redo } = edit
  const pictures = await Promise.all(edit.pictures.map(keptPng))
  const sources = await Promise.all(edit.sources.map(keptSource))
  await settle(['documents', documentId])
  const tx = (await database()).transaction(['documents', 'history', 'pictures', 'sources'], 'readwrite')
  const documents = tx.objectStore('documents')
  const document = await documents.get(documentId)
  if (document?.revision !== revision) {
    await tx.done
    throw new StoreError(document ? 'changed' : 'gone')
  }
  const updatedAt = await nextTime(documents)
  const files = tx.objectStore('sources')
  const stored = await files.index('documentId').getAllKeys(documentId)
  const baseId = document.baseId ?? (sources.length ? stored[0] : undefined)
  const used = new Set([baseId, ...filesIn(pages, undo, redo)])
  const unused = baseId === undefined ? [] : stored.filter((id) => !used.has(id))
  const thumbnail = samePages(pages.slice(0, 1), document.pages.slice(0, 1)) ? document.thumbnail : undefined
  await commit(tx, [
    () => documents.put({ ...document, ...(baseId !== undefined && { baseId }), ...(people && { people }), thumbnail, pages, items, formValues, revision: revision + 1, updatedAt }),
    () => tx.objectStore('history').put({ documentId, undo, redo }),
    ...pictures.map((picture) => () => tx.objectStore('pictures').put(picture)),
    ...sources.filter(({ id }) => used.has(id)).map((source) => () => files.put(source)),
    ...unused.map((id) => () => files.delete(id)),
  ])
  return revision + 1
}

/** The files these pages come from, and those that undo and redo go over to. */
const filesIn = (pages: PageRecord[], ...histories: Step[][]) =>
  [
    ...pages,
    ...histories.flat().flatMap((step) => ('pages' in step ? step.pages.flatMap(({ before, after }) => [before, after]) : [])),
  ].flatMap((page) => (page && 'sourceId' in page ? [page.sourceId] : []))

/** Keeps the Recent picture. It isn't a change to the document, so the revision and the time stay as they are. */
export async function setThumbnail(id: string, picture: Blob): Promise<void> {
  const thumbnail = await kept(picture)
  await settle(['documents', id])
  const tx = (await database()).transaction('documents', 'readwrite')
  const document = await tx.store.get(id)
  if (document) await tx.store.put({ ...document, thumbnail })
  await tx.done
}

/**
 * Keeps the finished copy with its document, as long as the document is still at the revision it was made from (D12).
 * It isn't a change to the document, so the revision and the time stay as they are.
 */
export async function keepSigned(id: string, { pdf, ...signed }: SignedCopy, signal?: AbortSignal): Promise<void> {
  if (pdf) await checkSpace(pdf.size)
  const file = pdf && (await kept(pdf))
  await settle(['documents', id])
  const tx = (await database()).transaction(['documents', 'files'], 'readwrite')
  const [documents, files] = [tx.objectStore('documents'), tx.objectStore('files')]
  const document = await documents.get(id)
  if (document?.revision !== signed.revision) {
    await tx.done
    throw new StoreError(document ? 'changed' : 'gone')
  }
  await commit(
    tx,
    [
      () => documents.put({ ...document, signed: { ...signed, ...(file && { pdf: true }) } }),
      () => (file ? files.put(file, ['signed', id]) : files.delete(['signed', id])), // the one of an earlier copy
    ],
    signal,
  )
}

/** Every request, in no order. */
export async function listRequests(): Promise<ListedRequest[]> {
  return (await database()).getAll('requests')
}

export async function getRequest(id: string): Promise<RequestRecord | undefined> {
  const tx = (await database()).transaction(['requests', 'files'])
  const [request, file] = await Promise.all([tx.objectStore('requests').get(id), tx.objectStore('files').get(['request', id])])
  return request && { ...request, pdf: blobOf(file!) }
}

export async function getRequestOf(documentId: string): Promise<RequestRecord | undefined> {
  const id = await (await database()).getKeyFromIndex('requests', 'documentId', documentId)
  return id === undefined ? undefined : getRequest(id)
}

/**
 * Keeps a request that has gone on, with the document it belongs to. `was` is the digest of the file it was judged
 * against, or nothing for one that wasn't kept yet. Refused when another tab took one meanwhile, so none is overwritten.
 * `back` is the address of a link that was opened here, which these turns are due in.
 */
export async function takeRequest(request: Omit<RequestRecord, 'sentAt'>, was: string | undefined, signal?: AbortSignal, back?: string): Promise<void> {
  // Said only once it is known that no other tab was first: with no room, this one goes on with its own.
  const noRoom = await checkSpace(request.pdf.size).catch((error: unknown) => error)
  const asked = await keptRequest(request)
  await settle(['documents', request.documentId])
  const tx = (await database()).transaction(['requests', 'documents', 'files', 'links'], 'readwrite')
  const [documents, requests, links] = [tx.objectStore('documents'), tx.objectStore('requests'), tx.objectStore('links')]
  const [known, document, link] = await Promise.all([requests.get(request.id), documents.get(request.documentId), back ? links.get(back) : undefined])
  if (!document || known?.digest !== was || (known && known.documentId !== request.documentId)) {
    await tx.done
    throw new StoreError(document ? 'changed' : 'gone')
  }
  if (noRoom) {
    await tx.done
    throw noRoom
  }
  const updatedAt = await nextTime(documents)
  const writes = [() => requests.put(asked.request), () => tx.objectStore('files').put(asked.pdf, ['request', request.id]), () => documents.put({ ...document, updatedAt })]
  await commit(tx, [...writes, ...(link && 'code' in link ? [() => links.put({ ...link, due: request.turns })] : [])], signal)
}

/** Notes that this very file was sent on. */
export async function setSent(id: string, digest: string): Promise<void> {
  const tx = (await database()).transaction('requests', 'readwrite')
  const known = await tx.store.get(id)
  if (known?.digest === digest) await tx.store.put({ ...known, sentAt: Date.now() })
  await tx.done
}

/** Every link, or those of one request, in no order. */
export async function listLinks(requestId?: string): Promise<LinkRecord[]> {
  const db = await database()
  return requestId === undefined ? db.getAll('links') : db.getAllFromIndex('links', 'requestId', requestId)
}

type Links = Pick<IDBPObjectStore<Schema, StoreNames<Schema>[], 'links', 'readwrite'>, 'put' | 'delete'>

/** Leaves of a link what stopping it takes, or nothing if it can't be stopped from here. */
function letGo(links: Links, link: LinkRecord) {
  const { address, requestId, endDay, owner } = link
  return owner && 'reader' in link ? links.put({ address, requestId, endDay, reader: link.reader, owner, state: 'stopping' }) : links.delete(address)
}

/**
 * Keeps a new link, before anything of it goes to the server: nothing may be there that this device can't stop. The
 * earlier ones that were made here for its request are to be stopped. One that another tab made for it, or a try whose
 * answer was lost, is given back instead.
 */
export async function startLink(made: MadeLink): Promise<MadeLink> {
  const tx = (await database()).transaction(['requests', 'links'], 'readwrite')
  const links = tx.objectStore('links')
  const [request, known] = await Promise.all([tx.objectStore('requests').getKey(made.requestId), links.index('requestId').getAll(made.requestId)])
  if (request === undefined) {
    await tx.done
    throw new StoreError('gone')
  }
  const own = known.filter((link): link is MadeLink => 'code' in link && !!link.owner)
  const same = own.find(({ state, digest, endDay }) => endDay >= today() && (state === 'live' || (state === 'making' && digest === made.digest)))
  const over = same ? [] : [...own, ...known.filter(({ state }) => state === 'ended')]
  await commit(tx, [...over.map((link) => () => letGo(links, link)), ...(same ? [] : [() => links.put(made)])])
  return same ?? made
}

/** Keeps a link that was opened here, once its request is. One that is known already stays as it is, above all one that was made here. */
export async function keepLink(link: OpenLink): Promise<void> {
  const tx = (await database()).transaction(['requests', 'links'], 'readwrite')
  const links = tx.objectStore('links')
  const [request, known] = await Promise.all([tx.objectStore('requests').getKey(link.requestId), links.getKey(link.address)])
  await commit(tx, request !== undefined && known === undefined ? [() => links.put(link)] : [])
}

/** Notes that a link was opened again, so that it is the last one that was. */
export async function reopenLink(address: string): Promise<void> {
  const tx = (await database()).transaction('links', 'readwrite')
  const known = await tx.store.get(address)
  await commit(tx, known && 'at' in known ? [() => tx.store.put({ ...known, at: Date.now() })] : [])
}

const ONWARDS = ['making', 'live', 'broken']

/**
 * Notes what was heard of a link, and gives what is kept of it then. It only ever goes on: a late answer brings nothing
 * back, neither a link that is to be stopped nor one that was forgotten.
 */
export async function noteLink(address: string, { state = 'making', sent = 0, due = 0 }: { state?: OpenLink['state'] | 'ended'; sent?: number; due?: number }): Promise<LinkRecord | undefined> {
  const tx = (await database()).transaction('links', 'readwrite')
  const known = await tx.store.get(address)
  if (!known || !('code' in known)) return known
  const { requestId, endDay, at } = known
  const next: LinkRecord =
    state === 'ended'
      ? { address, requestId, endDay, state, at }
      : {
          ...known,
          state: ONWARDS.indexOf(state) > ONWARDS.indexOf(known.state) ? state : known.state,
          sent: Math.max(sent, known.sent),
          ...(due > (known.due ?? 0) && { due }),
        }
  await commit(tx, [() => tx.store.put(next)])
  return next
}

/** Marks the links that were made here to be stopped, all or those of one request. They stay so until the server says they are gone. */
export async function markStopping(requestId?: string): Promise<void> {
  const tx = (await database()).transaction('links', 'readwrite')
  const known = await (requestId === undefined ? tx.store.getAll() : tx.store.index('requestId').getAll(requestId))
  await commit(tx, known.filter(({ owner }) => owner).map((link) => () => letGo(tx.store, link)))
}

/** Marks a link to be stopped, unless it was made after all, as then another tab may have sent it out. */
export async function callOff(address: string): Promise<void> {
  const tx = (await database()).transaction('links', 'readwrite')
  const known = await tx.store.get(address)
  await commit(tx, known?.state === 'making' ? [() => letGo(tx.store, known)] : [])
}

/** Forgets a link that isn't at the server any more. */
export async function forgetLink(address: string): Promise<void> {
  await (await database()).delete('links', address)
}

/** Deletes a document together with its sources, its history, its pictures, its signed copy and its request, whose links are to be stopped. */
export async function deleteDocument(id: string): Promise<void> {
  const tx = (await database()).transaction(['sources', 'documents', 'history', 'pictures', 'requests', 'files', 'links'], 'readwrite')
  const [sources, requests, files, links] = [tx.objectStore('sources'), tx.objectStore('requests'), tx.objectStore('files'), tx.objectStore('links')]
  const [keys, asked] = await Promise.all([sources.index('documentId').getAllKeys(id), requests.index('documentId').getAllKeys(id)])
  const linked = (await Promise.all(asked.map((key) => links.index('requestId').getAll(key)))).flat()
  await Promise.all([
    ...keys.map((key) => sources.delete(key)),
    ...asked.flatMap((key) => [requests.delete(key), files.delete(['request', key])]),
    ...linked.map((link) => letGo(links, link)),
    files.delete(['signed', id]),
    tx.objectStore('documents').delete(id),
    tx.objectStore('history').delete(id),
    tx.objectStore('pictures').delete(picturesOf(id)),
    tx.done,
  ])
}

/** The most signatures, and the most sets of initials, that are kept (S3). */
export const MOST_SAVED = 5

const byAge = (signatures: Stored<SignatureRecord>[], kind: SignatureKind) =>
  signatures.filter((signature) => signature.kind === kind).sort((a, b) => a.createdAt - b.createdAt)

/** The saved signatures or initials, the oldest first. */
export async function listSignatures(kind: SignatureKind): Promise<SignatureRecord[]> {
  const db = await database()
  const signatures = byAge(await db.getAll('signatures'), kind)
  return Promise.all(signatures.map(async (signature) => ({ ...signature, png: await opened(signature.png, async () => (await db.get('signatures', signature.id))?.png) })))
}

// What is written follows from what is there, read in the same transaction, so two tabs can't leave two defaults or a sixth.
async function changeSignatures(change: (all: Stored<SignatureRecord>[]) => { put?: Stored<SignatureRecord>[]; remove?: string }) {
  await settle(IDBKeyRange.bound(['signatures'], ['signatures', []]))
  const tx = (await database()).transaction('signatures', 'readwrite')
  const { put = [], remove } = change(await tx.store.getAll())
  await commit(tx, [...put.map((record) => () => tx.store.put(record)), ...(remove ? [() => tx.store.delete(remove)] : [])])
}

/** Keeps a signature. The first of its kind is the default. Throws StoreError('too-many') when there is no place for it. */
export async function addSignature(made: NewSignature): Promise<void> {
  const signature = await keptPng(made)
  await changeSignatures((all) => {
    const others = byAge(all, signature.kind)
    if (others.length >= MOST_SAVED) throw new StoreError('too-many')
    const createdAt = Math.max(Date.now(), (others.at(-1)?.createdAt ?? 0) + 1)
    return { put: [{ ...signature, isDefault: !others.length, createdAt }] }
  })
}

/** Has its tool place this one from now on. Changes nothing when it was deleted meanwhile. */
export const setDefaultSignature = (id: string) =>
  changeSignatures((all) => {
    const chosen = all.find((signature) => signature.id === id)
    if (!chosen) return {}
    return { put: byAge(all, chosen.kind).map((signature) => ({ ...signature, isDefault: signature === chosen })) }
  })

/** Deletes a saved signature. Documents keep their own copy. When it was the default, the oldest left takes its place. */
export const deleteSignature = (id: string) =>
  changeSignatures((all) => {
    const gone = all.find((signature) => signature.id === id)
    const next = gone?.isDefault && byAge(all, gone.kind).find((signature) => signature !== gone)
    return { remove: id, put: next ? [{ ...next, isDefault: true }] : [] }
  })

export async function getProfile(): Promise<Profile | undefined> {
  return (await database()).get('profile', 'me')
}

/** Changes what is given and leaves the rest as it is stored, which another tab may have changed. */
export async function updateProfile(change: Profile): Promise<void> {
  const tx = (await database()).transaction('profile', 'readwrite')
  const profile = await tx.store.get('me')
  await commit(tx, [() => tx.store.put({ ...profile, ...change }, 'me')])
}

export async function getCertificate(): Promise<CertificateRecord | undefined> {
  return (await database()).get('certificate', 'me')
}

/** Keeps a new certificate unless there is one already, as from another tab, and returns the one that is kept. Called off, it keeps none. */
export async function addCertificate(made: CertificateRecord, signal?: AbortSignal): Promise<CertificateRecord> {
  const tx = (await database()).transaction('certificate', 'readwrite')
  const known = await tx.store.get('me')
  await commit(tx, known ? [] : [() => tx.store.put(made, 'me')], signal)
  return known ?? made
}

// The same certificate can be kept anew, under another passphrase. Its key is encrypted with a new nonce each time.
const keptAs = (certificate?: CertificateRecord) => certificate && `${certificate.fingerprint} ${certificate.encryptedKey.nonce}`

/** Puts a certificate in place of `was`, or of none. Refused when another tab has changed it. */
export async function replaceCertificate(made: CertificateRecord, was: CertificateRecord | undefined): Promise<void> {
  const tx = (await database()).transaction('certificate', 'readwrite')
  const known = await tx.store.get('me')
  if (keptAs(known) !== keptAs(was)) throw new StoreError('changed')
  await commit(tx, [() => tx.store.put(made, 'me')])
}

const STORES = ['sources', 'documents', 'history', 'pictures', 'signatures', 'profile', 'certificate', 'requests', 'blobs'] as const

/** Everything, all from the same moment. */
export async function readEverything(): Promise<Everything> {
  await settle() // Safari couldn't read a Blob any more that is moved after this
  const tx = (await database()).transaction([...STORES, 'files'] as const)
  const pdfOf = async (of: 'signed' | 'request', id: string) => blobOf((await tx.objectStore('files').get([of, id]))!)
  // One PDF after the other: the browser can keep a Blob on disk, so they aren't all in memory.
  const sources: SourceRecord[] = []
  for await (const { value } of tx.objectStore('sources')) sources.push({ ...value, bytes: blobOf(value.bytes) })
  const documents: DocumentRecord[] = []
  for await (const { value } of tx.objectStore('documents')) {
    const { id, thumbnail, signed } = value
    const pdf = signed?.pdf === true ? await pdfOf('signed', id) : signed?.pdf
    documents.push({ ...value, thumbnail: thumbnail && blobOf(thumbnail), signed: signed && { ...signed, pdf } })
  }
  const requests: RequestRecord[] = []
  for await (const { value } of tx.objectStore('requests')) requests.push({ ...value, pdf: await pdfOf('request', value.id) })
  const [history, pictures, signatures, profile, certificate] = await Promise.all([
    tx.objectStore('history').getAll(),
    tx.objectStore('pictures').getAll(),
    tx.objectStore('signatures').getAll(),
    tx.objectStore('profile').get('me'),
    tx.objectStore('certificate').get('me'),
  ])
  const withBlob = <T extends { png: Kept | Blob }>(record: T) => ({ ...record, png: blobOf(record.png) })
  return { sources, documents, history, pictures: pictures.map(withBlob), signatures: signatures.map(withBlob), profile, certificate, requests }
}

/**
 * Puts all of this in place of all there is, or changes nothing. Every other tab loads again by itself, and this one has
 * to. A request that is as far along here stays as it is here, as a turn can't be made again. Links stay as well, and
 * those whose request is gone are to be stopped. What there is makes room for it, so whether it fits is for the write to say.
 */
export async function replaceEverything({ profile, certificate, ...all }: Everything): Promise<void> {
  // shortcut: every file is in memory at once, as one transaction writes them all. Write them in steps first if a backup is ever too large for that.
  const sources = await Promise.all(all.sources.map(keptSource))
  const pictures = await Promise.all(all.pictures.map(keptPng))
  const signatures = await Promise.all(all.signatures.map(keptPng))
  const asked = await Promise.all(all.requests.map(keptRequest))
  const made = await Promise.all(
    all.documents.map(async (document) => ({
      document: { ...document, thumbnail: document.thumbnail && (await kept(document.thumbnail)) },
      pdf: document.signed?.pdf && (await kept(document.signed.pdf)),
    })),
  )
  const tx = (await database()).transaction([...STORES, 'files', 'links'] as const, 'readwrite')
  const [files, links] = [tx.objectStore('files'), tx.objectStore('links')]
  const nextRevision = new Map((await tx.objectStore('documents').getAll()).map(({ id, revision }) => [id, revision + 1]))
  // Another tab may be about to save a change to a document that is replaced. At a revision past its own, it can't.
  const documents = made.map(({ document }) => {
    const { revision, signed } = document
    const later = Math.max(0, (nextRevision.get(document.id) ?? 0) - revision)
    return { ...document, revision: revision + later, signed: signed && { ...signed, revision: signed.revision + later, pdf: signed.pdf && (true as const) } }
  })
  const here = await tx.objectStore('requests').getAll()
  const requests = asked.map(({ request }) => {
    const known = here.find(({ id }) => id === request.id)
    return known && known.turns >= request.turns ? { ...known, documentId: request.documentId } : request
  })
  // Its document may have been backed up before its request was kept.
  requests.push(...here.filter(({ id, documentId, turns }) => turns && all.documents.some((document) => document.id === documentId) && !requests.some((request) => request.id === id || request.documentId === documentId)))
  // The file of a request that stays as it is here stays too.
  const unused = (await files.getAllKeys()).filter(([of, id]) => of === 'signed' || !requests.some((request) => request.id === id))
  const left = (await links.getAll()).filter(({ requestId }) => !requests.some(({ id }) => id === requestId))
  await commit(tx, [
    ...STORES.map((name) => () => tx.objectStore(name).clear()),
    ...unused.map((key) => () => files.delete(key)),
    ...left.map((link) => () => letGo(links, link)),
    ...sources.map((record) => () => tx.objectStore('sources').put(record)),
    ...documents.map((record) => () => tx.objectStore('documents').put(record)),
    ...made.flatMap(({ document, pdf }) => (pdf ? [() => files.put(pdf, ['signed', document.id])] : [])),
    ...all.history.map((record) => () => tx.objectStore('history').put(record)),
    ...pictures.map((record) => () => tx.objectStore('pictures').put(record)),
    ...signatures.map((record) => () => tx.objectStore('signatures').put(record)),
    ...requests.map((record) => () => tx.objectStore('requests').put(record)),
    ...asked.flatMap(({ request, pdf }) => (requests.includes(request) ? [() => files.put(pdf, ['request', request.id])] : [])),
    ...(profile ? [() => tx.objectStore('profile').put(profile, 'me')] : []),
    ...(certificate ? [() => tx.objectStore('certificate').put(certificate, 'me')] : []),
  ])
  replaced.postMessage('')
}

/**
 * Deletes everything OpenInk keeps on this device. The storage is closed from then on, until the page loads again, which
 * every other tab does by itself. `known` are the links that may go on working. With another one that was made here, as
 * in another tab just now, it deletes nothing: nobody could stop that one any more.
 */
export async function deleteEverything(known: readonly string[] = []): Promise<void> {
  const current = await database()
  const tx = current.transaction(current.objectStoreNames, 'readwrite')
  if ((await tx.objectStore('links').getAll()).some(({ owner, address }) => owner && !known.includes(address))) {
    await tx.done
    throw new StoreError('changed')
  }
  await commit(tx, [...current.objectStoreNames].map((name) => () => tx.objectStore(name).clear())) // so no link can be started for a request any more
  retire()
  current.close()
  try {
    await deleteDB(NAME)
  } catch (cause) {
    opening = undefined
    throw new StoreError('unavailable', { cause })
  }
  replaced.postMessage('')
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
