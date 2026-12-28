const MARK = new TextEncoder().encode('/OpenInkRequest ')

export function indexOf(bytes: Uint8Array, mark: Uint8Array, from = 0) {
  for (let at = bytes.indexOf(mark[0], from); at >= 0; at = bytes.indexOf(mark[0], at + 1)) if (mark.every((byte, i) => bytes[at + i] === byte)) return at
  return -1
}

/** Whether a base with a request is in the file: its catalog names the manifest in plain bytes, which no later save takes away. */
export function holdsRequest(bytes: Uint8Array) {
  for (let at = indexOf(bytes, MARK); at >= 0; at = indexOf(bytes, MARK, at + 1)) {
    if (/^\d+ 0 R/.test(String.fromCharCode(...bytes.subarray(at + MARK.length, at + MARK.length + 20)))) return true
  }
  return false
}
