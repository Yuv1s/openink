import { expect, test } from 'vitest'
import { backupKind, BackupError, openBackup, sealBackup } from '../src/lib/backup/file'
import { pack, unpack } from '../src/lib/backup/pack'

const PASSPHRASE = 'correct horse'
const MB = 1024 * 1024
const reason = (opening: Promise<unknown>) =>
  opening.then(
    () => 'none',
    (error: unknown) => (error instanceof BackupError ? error.reason : error),
  )
const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer())
const random = (size: number) => {
  const bytes = new Uint8Array(size)
  for (let at = 0; at < size; at += 65536) crypto.getRandomValues(bytes.subarray(at, at + 65536))
  return bytes
}

test.each([0, 1, 4 * MB - 1, 4 * MB, 4 * MB + 1, 9 * MB])('gives back %i bytes as they were', async (size) => {
  const content = random(size)
  const file = await sealBackup('everything', new Blob([content]), PASSPHRASE)
  expect(Buffer.compare(await bytesOf(await openBackup('everything', file, PASSPHRASE)), content)).toBe(0)
})

test('is as the format says, so that something else can read it', async () => {
  const file = await bytesOf(await sealBackup('certificate', new Blob(['hello']), 'pa\u0308ss'))
  expect(Buffer.from(file.subarray(0, 14)).toString('latin1')).toBe('OPENINK\0\x01\x02\x00\x09\x27\xc0') // 600,000 rounds
  expect(file.length).toBe(30 + 12 + 5 + 16)
  const typed = await crypto.subtle.importKey('raw', new TextEncoder().encode('p\u00e4ss'), 'PBKDF2', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: file.slice(14, 30), iterations: 600_000 }, typed, { name: 'AES-GCM', length: 256 }, false, ['decrypt'])
  const additionalData = new Uint8Array([...file.subarray(0, 30), 0, 0, 0, 0, 1])
  const text = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: file.slice(30, 42), additionalData }, key, file.slice(42))
  expect(new TextDecoder().decode(text)).toBe('hello')
})

test('never seals twice alike', async () => {
  const [one, two] = await Promise.all([1, 2].map(async () => bytesOf(await sealBackup('everything', new Blob(['same']), PASSPHRASE))))
  expect(Buffer.compare(one.subarray(14, 30), two.subarray(14, 30))).not.toBe(0)
  expect(Buffer.compare(one.subarray(30, 42), two.subarray(30, 42))).not.toBe(0)
})

test('refuses a wrong passphrase, and a file changed in any way', async () => {
  const file = await sealBackup('everything', new Blob([random(9 * MB)]), PASSPHRASE)
  const open = (...parts: BlobPart[]) => reason(openBackup('everything', new Blob(parts), PASSPHRASE))
  expect(await reason(openBackup('everything', file, 'Correct horse'))).toBe('wrong-passphrase')
  const sealed = 4 * MB + 28
  const [header, first, second, third] = [file.slice(0, 30), file.slice(30, 30 + sealed), file.slice(30 + sealed, 30 + 2 * sealed), file.slice(30 + 2 * sealed)]
  expect(await open(header, first, second, third)).toBe('none')
  expect(await open(header, first, second)).toBe('broken') // its end is gone
  expect(await open(header, first, third)).toBe('broken')
  expect(await open(header, second, first, third)).toBe('wrong-passphrase')
  expect(await open(header, first, first, third)).toBe('broken')
  expect(await open(header, first, second, third, 'more')).toBe('broken')
  expect(await open(header, first, second, third.slice(0, -1))).toBe('broken')
  expect(await open(header)).toBe('wrong-passphrase')
})

test('knows a backup, its kind, and one from a newer OpenInk', async () => {
  const file = await sealBackup('certificate', new Blob(['x']), PASSPHRASE)
  expect(await backupKind(file)).toBe('certificate')
  expect(await backupKind(new Blob(['%PDF-1.7 and then some more of it']))).toBeUndefined()
  expect(await backupKind(new Blob())).toBeUndefined()
  expect(await reason(openBackup('everything', file, PASSPHRASE))).toBe('not-backup')
  const changed = async (at: number, ...to: number[]) => {
    const bytes = await bytesOf(file)
    bytes.set(to, at)
    return new Blob([bytes])
  }
  expect(await reason(backupKind(await changed(8, 2)))).toBe('newer')
  // Bound to what is in it: calling it another kind doesn't make it one.
  expect(await reason(openBackup('everything', await changed(9, 1), PASSPHRASE))).toBe('wrong-passphrase')
  const started = performance.now()
  expect(await reason(openBackup('certificate', await changed(10, 0xff, 0xff, 0xff, 0xff), PASSPHRASE))).toBe('not-backup')
  expect(await reason(openBackup('certificate', await changed(10, 0, 0, 0, 1), PASSPHRASE))).toBe('not-backup')
  expect(await reason(openBackup('certificate', await changed(10, 0, 0x09, 0x27, 0xc1), PASSPHRASE))).toBe('not-backup') // one more than it has
  expect(performance.now() - started).toBeLessThan(500)
})

test('packs records with files and bytes in them', async () => {
  const value = {
    documents: [{ id: 'a', thumbnail: new Blob(['png'], { type: 'image/png' }), left: undefined, signed: { sessionId: new Uint8Array([1, 2, 3]) } }],
    key: new Uint8Array([4, 5]).buffer,
    empty: new Blob(),
    odd: { $: 'x', $$: ['y'], __proto: 1, 'a.$b': null },
  }
  const back = (await unpack(pack(value))) as typeof value
  const [{ thumbnail, ...document }] = back.documents
  expect(document).toEqual({ id: 'a', signed: { sessionId: new Uint8Array([1, 2, 3]) } })
  expect([thumbnail.type, await thumbnail.text(), back.empty.size]).toEqual(['image/png', 'png', 0])
  expect([...new Uint8Array(back.key)]).toEqual([4, 5])
  expect(back.odd).toEqual(value.odd)
})

test("doesn't pack what it couldn't give back", () => {
  expect(() => pack({ at: new Date() })).toThrow(TypeError)
  expect(() => pack({ at: Number.NaN })).toThrow(TypeError)
  expect(() => pack({ at: new Map() })).toThrow(TypeError)
})

test('makes no backup that would be too large to take back', async () => {
  expect(await unpack(pack('x'.repeat(98), 100))).toBe('x'.repeat(98)) // and its quotes
  expect(() => pack('x'.repeat(99), 100)).toThrow(expect.objectContaining({ reason: 'too-large' }))
})

test('unpacks nothing that is cut short, too long or made up', async () => {
  const packed = pack({ a: new Uint8Array(10) })
  const made = (json: string, ...rest: BlobPart[]) => {
    const bytes = new TextEncoder().encode(json)
    return new Blob([new Uint8Array([0, 0, 0, bytes.length]), bytes, ...rest])
  }
  for (const bad of [
    new Blob(),
    packed.slice(0, 10),
    packed.slice(0, -1),
    new Blob([packed, 'x']),
    made('{'),
    made('{"$":["bytes",-1]}'),
    made('{"$":["bytes",1e300]}'),
    made('{"$":["key",1]}', 'x'),
    made('{"$":1}'),
  ]) {
    expect(await reason(unpack(bad))).toBe('broken')
  }
})
