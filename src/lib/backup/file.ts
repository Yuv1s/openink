// The backup file (D36): a header, then pieces of up to 4 MB, each encrypted by itself. Every piece is bound to the
// header, to its place and to whether it is the last, so none can be changed, moved, left out or put in from elsewhere.

const MAGIC = new TextEncoder().encode('OPENINK\0')
const VERSION = 1
const HEADER = 30 // MAGIC, a byte each for the version and the kind, 4 for the rounds, 16 of salt
const PIECE = 4 * 1024 * 1024
const NONCE = 12
const SEALED = NONCE + PIECE + 16 // with the tag
const ROUNDS = 600_000

/** What a file holds: everything OpenInk keeps, or only the certificate. */
export const KINDS = { everything: 1, certificate: 2 } as const
export type BackupKind = keyof typeof KINDS

export type BackupProblem = 'not-backup' | 'newer' | 'wrong-passphrase' | 'broken' | 'too-large' | 'unchecked'

export class BackupError extends Error {
  readonly reason: BackupProblem

  constructor(reason: BackupProblem, options?: ErrorOptions) {
    super(`Backup can't be used: ${reason}`, options)
    this.name = 'BackupError'
    this.reason = reason
  }
}

const { subtle } = crypto

/** A key from a passphrase, as D6 has it for imported keys and backups. */
export async function keyFrom(passphrase: string, salt: Uint8Array<ArrayBuffer>) {
  // The same letter can be typed as one character or as two.
  const typed = await subtle.importKey('raw', new TextEncoder().encode(passphrase.normalize('NFC')), 'PBKDF2', false, ['deriveKey'])
  return subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ROUNDS }, typed, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

/** What a piece is bound to. */
function placeOf(header: Uint8Array, index: number, last: boolean) {
  const place = new Uint8Array(HEADER + 5)
  place.set(header)
  new DataView(place.buffer).setUint32(HEADER, index)
  place[HEADER + 4] = Number(last)
  return place
}

export async function sealBackup(kind: BackupKind, content: Blob, passphrase: string): Promise<Blob> {
  const header = new Uint8Array(HEADER)
  header.set(MAGIC)
  header.set([VERSION, KINDS[kind]], 8)
  new DataView(header.buffer).setUint32(10, ROUNDS)
  const salt = crypto.getRandomValues(new Uint8Array(16))
  header.set(salt, 14)
  const key = await keyFrom(passphrase, salt)
  const pieces: Blob[] = []
  for (let start = 0, last = false; !last; start += PIECE) {
    last = start + PIECE >= content.size
    const nonce = crypto.getRandomValues(new Uint8Array(NONCE))
    const additionalData = placeOf(header, pieces.length, last)
    const sealed = await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData }, key, await content.slice(start, start + PIECE).arrayBuffer())
    pieces.push(new Blob([nonce, sealed])) // which the browser can keep on disk, so a large backup isn't all in memory
  }
  return new Blob([header, ...pieces], { type: 'application/octet-stream' })
}

/** What kind of backup a file says it is, or undefined when it isn't one. Throws for one that a newer OpenInk made. */
export async function backupKind(file: Blob): Promise<BackupKind | undefined> {
  const header = new Uint8Array(await file.slice(0, HEADER).arrayBuffer())
  if (header.length < HEADER || MAGIC.some((byte, i) => header[i] !== byte)) return undefined
  if (header[8] > VERSION) throw new BackupError('newer')
  return (Object.keys(KINDS) as BackupKind[]).find((kind) => KINDS[kind] === header[9])
}

/** What is in a backup of this kind, once all of it was checked. Throws BackupError. */
export async function openBackup(kind: BackupKind, file: Blob, passphrase: string): Promise<Blob> {
  if ((await backupKind(file)) !== kind) throw new BackupError('not-backup')
  const header = new Uint8Array(await file.slice(0, HEADER).arrayBuffer())
  const rounds = new DataView(header.buffer).getUint32(10)
  if (header[8] !== VERSION || rounds !== ROUNDS) throw new BackupError('not-backup')
  const key = await keyFrom(passphrase, header.slice(14))
  const pieces: Blob[] = []
  for (let start = HEADER, last = false; !last; start += SEALED) {
    last = start + SEALED >= file.size
    const sealed = await file.slice(start, start + SEALED).arrayBuffer()
    const additionalData = placeOf(header, pieces.length, last)
    const piece = await subtle.decrypt({ name: 'AES-GCM', iv: sealed.slice(0, NONCE), additionalData }, key, sealed.slice(NONCE)).catch((cause: unknown) => {
      if (!(cause instanceof DOMException && cause.name === 'OperationError')) throw cause
      // Nothing tells a wrong passphrase from a changed first piece.
      throw new BackupError(pieces.length ? 'broken' : 'wrong-passphrase', { cause })
    })
    pieces.push(new Blob([piece]))
  }
  return new Blob(pieces)
}
