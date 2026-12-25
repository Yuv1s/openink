import { BackupError } from './file'

// Records as one run of bytes: the length of some JSON, the JSON, and after it the bytes that JSON can't hold, in order.
// In the JSON each of those is {"$": [what, size, type]}. A name in a record that starts with $ gets another one.

const MOST_JSON = 256 * 1024 * 1024

/** Throws BackupError('too-large') for more than `unpack` takes back. */
export function pack(value: unknown, most = MOST_JSON): Blob {
  const parts: BlobPart[] = []
  const plain = (value: unknown): unknown => {
    if (value instanceof Blob) return parts.push(value), { $: ['blob', value.size, value.type] }
    if (value instanceof Uint8Array) return parts.push(value as Uint8Array<ArrayBuffer>), { $: ['bytes', value.length] }
    if (value instanceof ArrayBuffer) return parts.push(value), { $: ['buffer', value.byteLength] }
    if (Array.isArray(value)) return value.map(plain)
    if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('A backup holds only finite numbers')
    if (typeof value !== 'object' || value === null) return value
    // Anything else, such as a key or a Date, would come back as something it wasn't.
    if (Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError(`A backup can't hold a ${value.constructor?.name}`)
    return Object.fromEntries(Object.entries(value).map(([name, value]) => [name.startsWith('$') ? `$${name}` : name, plain(value)]))
  }
  const json = new TextEncoder().encode(JSON.stringify(plain(value)))
  if (json.length > most) throw new BackupError('too-large')
  const length = new Uint8Array(4)
  new DataView(length.buffer).setUint32(0, json.length)
  return new Blob([length, json, ...parts])
}

/** The other way. Throws BackupError unless every byte is accounted for. */
export async function unpack(packed: Blob): Promise<unknown> {
  const sure = (it: unknown) => {
    if (!it) throw new BackupError('broken')
  }
  sure(packed.size >= 4)
  const length = new DataView(await packed.slice(0, 4).arrayBuffer()).getUint32(0)
  let at = 4 + length
  sure(length <= MOST_JSON && at <= packed.size)
  const whole = async (value: unknown): Promise<unknown> => {
    if (typeof value !== 'object' || value === null) return value
    if (Array.isArray(value)) {
      const all = []
      for (const one of value) all.push(await whole(one)) // in turn, as the bytes are
      return all
    }
    if ('$' in value) {
      sure(Array.isArray(value.$))
      const [what, size, type] = value.$ as unknown[]
      sure(Number.isSafeInteger(size) && (size as number) >= 0 && at + (size as number) <= packed.size)
      const part = packed.slice(at, (at += size as number), typeof type === 'string' ? type : '')
      if (what === 'blob') return part
      sure(what === 'bytes' || what === 'buffer')
      const bytes = await part.arrayBuffer()
      return what === 'buffer' ? bytes : new Uint8Array(bytes)
    }
    const entries: [string, unknown][] = []
    for (const [name, one] of Object.entries(value)) entries.push([name.startsWith('$$') ? name.slice(1) : name, await whole(one)])
    return Object.fromEntries(entries)
  }
  let json: unknown
  try {
    json = JSON.parse(await packed.slice(4, at).text())
  } catch (cause) {
    throw new BackupError('broken', { cause })
  }
  const value = await whole(json)
  sure(at === packed.size)
  return value
}
