import { fromPortable, toPortable, unlock } from './certificate'
import { mustBeCertificate, mustBeRecords, type PortableCertificate } from './lib/backup/contents'
import { BackupError, openBackup, sealBackup } from './lib/backup/file'
import { pack, unpack } from './lib/backup/pack'
import { CertificateError } from './lib/sign/problem'
import { readEverything, replaceCertificate, replaceEverything, VERSION, type CertificateRecord, type RequestRecord } from './lib/store'
import { judge, recordOf } from './requests'

const wipe = (certificate?: PortableCertificate) => certificate?.kind === 'self' && certificate.pkcs8.fill(0)

/** Everything on this device in one file that only the passphrase opens (D36). */
export async function backUpEverything(passphrase: string): Promise<Blob> {
  const { certificate, ...records } = await readEverything()
  mustBeRecords(records) // one that couldn't be restored is no backup, and this is when to say so
  const portable = certificate && (await toPortable(certificate))
  try {
    return await sealBackup('everything', pack({ store: VERSION, madeAt: Date.now(), records, certificate: portable }), passphrase)
  } finally {
    wipe(portable)
  }
}

/** A backup that was opened, and checked to the last byte. */
export interface Checked {
  madeAt: number
  documents: number
  /** Puts it in place of everything on this device. This page has to load again after it. */
  restore: () => Promise<void>
}

/** Throws BackupError, with nothing changed. */
export async function checkBackup(file: Blob, passphrase: string): Promise<Checked> {
  const held = (await unpack(await openBackup('everything', file, passphrase))) as { store?: unknown; madeAt?: unknown; records?: unknown; certificate?: unknown } | null
  if (typeof held?.store !== 'number' || typeof held.madeAt !== 'number') throw new BackupError('broken')
  // shortcut: every backup so far is of the version it is restored to. One from before a change of shape has to be changed too, once there is one.
  if (held.store > VERSION) throw new BackupError('newer')
  const { madeAt } = held
  const records: unknown = held.store < 8 && typeof held.records === 'object' ? { ...held.records, requests: [] } : held.records // from before there were any
  mustBeRecords(records)
  for (const request of records.requests) await mustBeJudged(request)
  const certificate = held.certificate === undefined ? undefined : await certificateIn(held.certificate)
  return { madeAt, documents: records.documents.length, restore: () => replaceEverything({ ...records, certificate }) }
}

/** What a backup says of a request is only taken when its file says the same, or "2 of 2 signed" would be anybody's to write. */
async function mustBeJudged(request: RequestRecord) {
  const bytes = new Uint8Array(await request.pdf.arrayBuffer())
  const judged = await judge(bytes).catch((cause: unknown) => {
    throw new BackupError('unchecked', { cause })
  })
  const { id, people, turns, digest } = judged ? await recordOf(bytes, { manifest: judged.manifest, turns: judged.turns.length }, false) : {}
  if (id !== request.id || turns !== request.turns || digest !== request.digest || people?.length !== request.people.length) throw new BackupError('broken')
  if (!people.every(({ name, email }, at) => name === request.people[at].name && email === request.people[at].email)) throw new BackupError('broken')
}

const orBroken = (cause: unknown) => {
  throw cause instanceof CertificateError ? new BackupError('broken', { cause }) : cause
}

async function certificateIn(held: unknown): Promise<CertificateRecord> {
  mustBeCertificate(held)
  return fromPortable(held).catch(orBroken)
}

/** Only the certificate. One that was brought has its passphrase already, which has to be this one: undefined when it isn't. */
export async function backUpCertificate(certificate: CertificateRecord, passphrase: string): Promise<Blob | undefined> {
  if (certificate.kind === 'imported' && !(await unlock(certificate, passphrase).catch(orBroken))) return undefined
  const portable = await toPortable(certificate)
  try {
    return await sealBackup('certificate', pack(portable), passphrase)
  } finally {
    wipe(portable)
  }
}

/** Puts the certificate in a backup in place of `was`, or of none. Throws BackupError. */
export async function restoreCertificate(file: Blob, passphrase: string, was: CertificateRecord | undefined): Promise<CertificateRecord> {
  const certificate = await certificateIn(await unpack(await openBackup('certificate', file, passphrase)))
  if (certificate.kind === 'imported' && !(await unlock(certificate, passphrase).catch(orBroken))) throw new BackupError('broken')
  await replaceCertificate(certificate, was)
  return certificate
}

/** Why a backup can't be used, and what to do, in plain words. */
export function whyNotBackup({ reason }: BackupError): string {
  switch (reason) {
    case 'too-large':
      return "There's too much here for one backup. Delete documents you no longer need, then try again."
    case 'not-backup':
      return "This isn't an OpenInk backup. Choose a file that ends in .openink."
    case 'newer':
      return 'This backup is from a newer OpenInk. Reload the app to update it, then try again.'
    case 'wrong-passphrase':
      return "This passphrase doesn't open the backup. Check it, or the file may be damaged."
    case 'unchecked':
      return "OpenInk couldn't finish checking this backup, so it left everything as it was. Try again."
    case 'broken':
      return 'This backup is damaged or incomplete, so OpenInk left everything as it was.'
  }
}
