// A sealed part is a version byte, a random nonce and the AES-GCM ciphertext. The version and the part's number are
// bound into the seal, so the server can't change or cut a part, or pass it off as another number. Of two that were
// sealed for one number it can show either: only the signatures inside say which belongs to the file before it.

const VERSION = 1
const NONCE = 12
/** How much longer a part gets. */
export const SEAL = 1 + NONCE + 16

function how(nonce: Uint8Array<ArrayBuffer>, part: number) {
  if (!Number.isInteger(part) || part < 0 || part > 255) throw new RangeError('not a part') // a byte would quietly make it another one
  return { name: 'AES-GCM', iv: nonce, additionalData: Uint8Array.of(VERSION, part) }
}

export async function seal(key: CryptoKey, part: number, bytes: Uint8Array<ArrayBuffer>) {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE))
  const sealed = new Uint8Array(bytes.length + SEAL)
  sealed[0] = VERSION
  sealed.set(nonce, 1)
  sealed.set(new Uint8Array(await crypto.subtle.encrypt(how(nonce, part), key, bytes)), 1 + NONCE)
  return sealed
}

/** Nothing if it isn't what was sealed as this part. */
export async function unseal(key: CryptoKey, part: number, sealed: Uint8Array<ArrayBuffer>) {
  if (sealed.length < SEAL || sealed[0] !== VERSION) return
  const bytes = await crypto.subtle.decrypt(how(sealed.slice(1, 1 + NONCE), part), key, sealed.subarray(1 + NONCE)).catch(() => undefined)
  return bytes && new Uint8Array(bytes)
}
