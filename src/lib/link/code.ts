import { url64 } from '../url64'

// A link is https://…/#/sign/<code> (BUILDPLAN, Phase 8). The code is all there is to it: 16 random bytes, the day it
// ends and the version. What is after the # goes to no server.

const VERSION = 1
const DAY = 24 * 60 * 60 * 1000
const MB = 1024 * 1024

/** What the server takes, in sealed bytes. It holds the same numbers (server/src/limits.ts). */
export const LINK_LIMITS = { file: 25 * MB, turn: 16 * MB, envelope: 40 * MB, parts: 11, days: 30 }

export const today = () => Math.floor(Date.now() / DAY)
/** When a link that ends on this day stops working. */
export const endOf = (endDay: number) => new Date((endDay + 1) * DAY)

export function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(19))
  new DataView(bytes.buffer).setUint16(16, today() + LINK_LIMITS.days)
  bytes[18] = VERSION
  return url64(bytes)
}

/** Another random token, which only the device that made the link has. */
export const newOwner = () => url64(crypto.getRandomValues(new Uint8Array(32)))

/** The secret and the day it ends, or nothing if this isn't a link's code. */
export function readCode(code: string) {
  if (!/^[\w-]{26}$/.test(code)) return
  const bytes = Uint8Array.from(atob(code.replaceAll('-', '+').replaceAll('_', '/')), (letter) => letter.charCodeAt(0))
  if (bytes[18] !== VERSION || url64(bytes) !== code) return
  return { secret: bytes.slice(0, 16), endDay: new DataView(bytes.buffer).getUint16(16) }
}

/** What the server is shown to read and add, and what the envelope is called there. Neither gives the file's key away. */
export async function readerOf(code: string) {
  const read = readCode(code)
  if (!read) throw new Error('not a code')
  const reader = `${read.endDay}.${url64(new Uint8Array(await crypto.subtle.deriveBits(...(await from(read, 'reader token')), 256)))}`
  return { reader, address: await sha256(reader), endDay: read.endDay }
}

/** What the parts are sealed with. */
export async function keyOf(code: string) {
  const read = readCode(code)
  if (!read) throw new Error('not a code')
  return crypto.subtle.deriveKey(...(await from(read, 'file key')), { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

async function from({ secret, endDay }: { secret: Uint8Array<ArrayBuffer>; endDay: number }, label: string): Promise<[HkdfParams, CryptoKey]> {
  const info = new TextEncoder().encode(`openink link ${VERSION} ${label} ${endDay}`)
  return [{ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info }, await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits', 'deriveKey'])]
}

export async function sha256(text: string) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')
}
