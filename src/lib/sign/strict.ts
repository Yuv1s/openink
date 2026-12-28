// A PDF reader for judging signatures (D8). pdf-lib and pdf.js both repair a broken file without a word, so what they
// find is not proof of what is there. This one reads only what the signatures need, and throws at anything unclear.

/** The file, or the part of it that was needed, can't be read in exactly one way. */
export class Unclear extends Error {
  readonly reason: 'unclear' | 'locked'

  constructor(reason: Unclear['reason'] = 'unclear') {
    super(`Can't check: ${reason}`)
    this.reason = reason
  }
}

export function need(sure: unknown): asserts sure {
  if (!sure) throw new Unclear()
}

export class Name {
  readonly name: string
  constructor(name: string) {
    this.name = name
  }
}

export class Ref {
  readonly num: number
  readonly gen: number
  constructor(num: number, gen: number) {
    this.num = num
    this.gen = gen
  }
}

/** A string as written, between its brackets, and where it is, brackets included. */
export class Text {
  readonly raw: string
  readonly hex: boolean
  readonly start: number
  readonly end: number
  constructor(raw: string, hex: boolean, start: number, end: number) {
    this.raw = raw
    this.hex = hex
    this.start = start
    this.end = end
  }
}

export type Dict = Map<string, Value>
export type Value = null | boolean | number | Name | Ref | Text | Value[] | Dict

export interface Found {
  value: Value
  /** The bytes of a stream, as stored. */
  stream?: Uint8Array
  /** Where the object is in the file. An object that is packed in a stream has no place of its own. */
  at?: { start: number; end: number }
}

const MAX_DEPTH = 100
const MAX_SECTIONS = 1000
const MAX_ENTRIES = 2_000_000
const MAX_INFLATED = 50 * 1024 * 1024

const codes = (text: string) => new Set(Array.from(text, (char) => char.charCodeAt(0)))
const SPACE = codes('\0\t\n\f\r ')
const DELIMITER = codes('()<>[]{}/%')
const [LF, CR] = [10, 13]

export const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

/** Each byte as the character with its number. TextDecoder's latin1 is another table. */
export function charsOf(bytes: Uint8Array): string {
  let text = ''
  for (let at = 0; at < bytes.length; at += 8192) text += String.fromCharCode(...bytes.subarray(at, at + 8192))
  return text
}

class Parser {
  at: number
  private readonly bytes: Uint8Array

  constructor(bytes: Uint8Array, at = 0) {
    this.bytes = bytes
    this.at = at
  }

  skipSpace() {
    for (;;) {
      if (SPACE.has(this.bytes[this.at])) this.at++
      else if (this.bytes[this.at] === 0x25) while (this.at < this.bytes.length && ![LF, CR].includes(this.bytes[this.at])) this.at++
      else return
    }
  }

  private isEnd(at: number) {
    return at >= this.bytes.length || SPACE.has(this.bytes[at]) || DELIMITER.has(this.bytes[at])
  }

  /** The characters up to the next space or delimiter. */
  word(): string {
    const start = this.at
    while (!this.isEnd(this.at)) this.at++
    return charsOf(this.bytes.subarray(start, this.at))
  }

  /** Whether this word is next, which is then read. */
  takes(word: string): boolean {
    const end = this.at + word.length
    if (!this.isEnd(end) || charsOf(this.bytes.subarray(this.at, end)) !== word) return false
    this.at = end
    return true
  }

  count(): number {
    this.skipSpace()
    const word = this.word()
    need(/^\d{1,15}$/.test(word))
    return Number(word)
  }

  /** Reads one line end. */
  lineEnd() {
    const start = this.at
    if (this.bytes[this.at] === CR) this.at++
    if (this.bytes[this.at] === LF) this.at++
    need(this.at > start)
  }

  value(depth = 0): Value {
    need(depth < MAX_DEPTH)
    this.skipSpace()
    const start = this.at
    const [first, second] = [this.bytes[start], this.bytes[start + 1]]
    if (first === 0x2f) return this.name()
    if (first === 0x28) return this.literal()
    if (first === 0x3c && second === 0x3c) return this.dict(depth)
    if (first === 0x3c) return this.hex()
    if (first === 0x5b) {
      this.at++
      const list: Value[] = []
      for (;;) {
        this.skipSpace()
        if (this.bytes[this.at] === 0x5d) break
        list.push(this.value(depth + 1))
      }
      this.at++
      return list
    }
    const word = this.word()
    if (word === 'null') return null
    if (word === 'true' || word === 'false') return word === 'true'
    need(/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word))
    return this.ref(word) ?? Number(word)
  }

  private ref(num: string): Ref | undefined {
    if (!/^\d{1,10}$/.test(num)) return undefined
    const after = this.at
    this.skipSpace()
    const gen = this.word()
    this.skipSpace()
    if (/^\d{1,5}$/.test(gen) && this.takes('R')) return new Ref(Number(num), Number(gen))
    this.at = after
    return undefined
  }

  private name(): Name {
    this.at++
    const name = this.word().replace(/#([\da-f]{2})?/gi, (_, hex?: string) => {
      need(hex)
      return String.fromCharCode(parseInt(hex, 16))
    })
    return new Name(name)
  }

  private hex(): Text {
    const start = this.at
    const close = this.bytes.indexOf(0x3e, start)
    need(close > 0)
    this.at = close + 1
    const raw = charsOf(this.bytes.subarray(start + 1, close))
    need(/^[\da-f\0\t\n\f\r ]*$/i.test(raw))
    return new Text(raw, true, start, this.at)
  }

  private literal(): Text {
    const start = this.at++
    for (let open = 1; open; this.at++) {
      need(this.at < this.bytes.length)
      const byte = this.bytes[this.at]
      if (byte === 0x5c) this.at++
      else if (byte === 0x28) open++
      else if (byte === 0x29) open--
    }
    return new Text(charsOf(this.bytes.subarray(start + 1, this.at - 1)), false, start, this.at)
  }

  private dict(depth: number): Dict {
    this.at += 2
    const dict: Dict = new Map()
    for (;;) {
      this.skipSpace()
      if (this.bytes[this.at] === 0x3e) break
      need(this.bytes[this.at] === 0x2f)
      const { name } = this.name()
      need(!dict.has(name)) // readers differ on which of the two counts
      dict.set(name, this.value(depth + 1))
    }
    need(this.bytes[this.at + 1] === 0x3e)
    this.at += 2
    return dict
  }
}

/** Where an object is: at an offset, or packed in a stream. */
type Entry = { offset: number; gen: number } | { packedIn: number; index: number } | 'free'

interface Section {
  offset: number
  entries: Map<number, Entry>
  trailer: Dict
  prev?: number
}

const same = (a: Entry, b: Entry) => JSON.stringify(a) === JSON.stringify(b)

/** What one state of a PDF holds, found through its own index and no other way. */
export class StrictPdf {
  readonly bytes: Uint8Array
  /** The newest first. */
  readonly sections: Section[] = []
  private readonly packed = new Map<number, Promise<{ num: number; value: Value }[]>>()
  private offsets?: Float64Array
  private inflated = 0

  private constructor(bytes: Uint8Array) {
    this.bytes = bytes
  }

  /** Reads the newest state, or the one that has its newest index at `from`. */
  static async open(bytes: Uint8Array, from?: number): Promise<StrictPdf> {
    need(charsOf(bytes.subarray(0, 5)) === '%PDF-') // offsets count from here
    const pdf = new StrictPdf(bytes)
    let next: number | undefined = from ?? newestIndex(bytes)
    const seen = new Set<number>()
    let entries = 0
    while (next !== undefined) {
      need(!seen.has(next) && seen.size < MAX_SECTIONS)
      seen.add(next)
      const section = await pdf.section(next)
      if (section.trailer.has('Encrypt')) throw new Unclear('locked')
      entries += section.entries.size
      need(entries <= MAX_ENTRIES)
      pdf.sections.push(section)
      next = section.prev
    }
    return pdf
  }

  get trailer(): Dict {
    return this.sections[0].trailer
  }

  /** The file as it was after each save, the newest first. A file made for fast viewing has its first index in two parts. */
  *states(): Generator<StrictPdf> {
    for (const [i, { [i - 1]: newer }] of this.sections.map((_, i, all) => [i, all] as const)) {
      if (newer && newer.prev! > newer.offset) continue
      const state = new StrictPdf(this.bytes)
      state.sections.push(...this.sections.slice(i))
      yield state
    }
  }

  private entry(num: number): Entry | undefined {
    return this.sections.find(({ entries }) => entries.has(num))?.entries.get(num)
  }

  /** What a value comes to: itself, or the object it names. An object that isn't there is null, as the format says. */
  async find(value: Value | undefined): Promise<Found> {
    if (!(value instanceof Ref)) return { value: value ?? null }
    const size = this.trailer.get('Size')
    need(isCount(size) && value.num < size)
    const entry = this.entry(value.num)
    if (!entry || entry === 'free') return { value: null }
    if ('packedIn' in entry) {
      need(value.gen === 0)
      const held = (await this.unpack(entry.packedIn))[entry.index]
      need(held?.num === value.num && !(held.value instanceof Ref))
      return { value: held.value }
    }
    need(entry.gen === value.gen)
    const found = await this.objectAt(entry.offset, value)
    need(!(found.value instanceof Ref))
    need(!this.startsInside(found.at.start, found.at.end))
    return found
  }

  async dict(value: Value | undefined): Promise<Dict | undefined> {
    const { value: held, stream } = await this.find(value)
    return held instanceof Map && !stream ? held : undefined
  }

  /** Whether the index has another object start within this one, so that it can be read in two ways. */
  private startsInside(start: number, end: number): boolean {
    const offsets = this.starts()
    let [low, high] = [0, offsets.length]
    while (low < high) {
      const middle = (low + high) >> 1
      if (offsets[middle] <= start) low = middle + 1
      else high = middle
    }
    return low < offsets.length && offsets[low] < end
  }

  /** Where the index has objects start, in their order in the file. */
  private starts() {
    if (!this.offsets) {
      const all: number[] = []
      for (const { entries } of this.sections) for (const entry of entries.values()) if (entry !== 'free' && 'offset' in entry) all.push(entry.offset)
      this.offsets = Float64Array.from(all).sort()
    }
    return this.offsets
  }

  private async objectAt(offset: number, expected?: Ref) {
    need(offset > 0 && offset < this.bytes.length && !SPACE.has(this.bytes[offset]))
    const parser = new Parser(this.bytes, offset)
    const [num, gen] = [parser.count(), parser.count()]
    need(!expected || (num === expected.num && gen === expected.gen))
    parser.skipSpace()
    need(parser.takes('obj'))
    const value = parser.value()
    parser.skipSpace()
    let stream: Uint8Array | undefined
    if (parser.takes('stream')) {
      need(value instanceof Map)
      parser.lineEnd()
      need(this.bytes[parser.at - 1] === LF) // after a lone CR, readers differ on where the data starts
      const length = value.get('Length')
      // An index stream is read before there is an index to find its length through.
      const size = length instanceof Ref && expected ? await this.length(length) : length
      need(isCount(size) && parser.at + size <= this.bytes.length)
      stream = this.bytes.subarray(parser.at, parser.at + size)
      parser.at += size
      parser.skipSpace()
      need(parser.takes('endstream'))
      parser.skipSpace()
    }
    need(parser.takes('endobj'))
    return { value, stream, at: { start: offset, end: parser.at } }
  }

  /** A stream's length, kept as an object of its own: a plain number, so that two streams can't lean on each other. */
  private async length(ref: Ref): Promise<Value> {
    const entry = this.entry(ref.num)
    need(entry && entry !== 'free' && 'offset' in entry)
    const parser = new Parser(this.bytes, entry.offset)
    need(parser.count() === ref.num && parser.count() === ref.gen)
    parser.skipSpace()
    need(parser.takes('obj'))
    const size = parser.count()
    parser.skipSpace()
    need(parser.takes('endobj'))
    return size
  }

  /** The objects in an object stream, in their order there. */
  private unpack(num: number) {
    let objects = this.packed.get(num)
    if (!objects) {
      objects = this.unpackOnce(num)
      this.packed.set(num, objects)
    }
    return objects
  }

  private async unpackOnce(num: number) {
    const entry = this.entry(num)
    need(entry && entry !== 'free' && 'offset' in entry) // never packed itself
    const { value: dict, stream } = await this.find(new Ref(num, entry.gen))
    need(stream && dict instanceof Map && isName(dict.get('Type'), 'ObjStm'))
    const [count, first] = [dict.get('N'), dict.get('First')]
    const bytes = await this.decode(dict, stream)
    need(isCount(count) && isCount(first) && first <= bytes.length && count <= bytes.length)
    const header = new Parser(bytes.subarray(0, first))
    const places = Array.from({ length: count }, () => [header.count(), header.count()])
    return places.map(([held, offset], i) => {
      const parser = new Parser(bytes, first + offset)
      const value = parser.value()
      need(parser.at <= first + (places[i + 1]?.[1] ?? Infinity)) // in order and apart, as the format says
      return { num: held, value }
    })
  }

  private async decode(dict: Dict, stream: Uint8Array) {
    const bytes = await decode(dict, stream, MAX_INFLATED - this.inflated)
    this.inflated += bytes.length
    return bytes
  }

  /**
   * Whether anything refers to an object that could not be there yet when it was saved, or a later save gives numbers out
   * again. Whoever saves next then chooses what shows in that place, in what was signed before.
   */
  async refersAhead(): Promise<boolean> {
    for (const [i, { entries, trailer }] of this.sections.entries()) {
      const state = new StrictPdf(this.bytes)
      state.sections.push(...this.sections.slice(i))
      state.inflated = this.inflated
      state.offsets = this.starts() // once, as there can be many of both
      const [size, older] = [trailer.get('Size'), this.sections[i + 1]?.trailer.get('Size') ?? 0]
      need(isCount(size) && isCount(older))
      if (size < older) return true
      for (const [num, entry] of entries) {
        if (entry === 'free') continue
        const toVisit = [(await state.find(new Ref(num, 'gen' in entry ? entry.gen : 0))).value]
        while (toVisit.length) {
          const value = toVisit.pop()!
          if (value instanceof Ref && value.num >= size) return true
          if (value instanceof Map || Array.isArray(value)) for (const one of value.values()) toVisit.push(one)
        }
      }
      this.inflated = state.inflated
    }
    return false
  }

  /** Whether a signature's range of bytes is written anywhere, also where it is packed. What can't be unpacked can't be told. */
  async hasRange(): Promise<boolean> {
    if (hasRange(this.bytes)) return true
    const read = new Set<number>()
    for (const [i, { entries }] of this.sections.entries()) {
      const state = new StrictPdf(this.bytes)
      state.sections.push(...this.sections.slice(i))
      state.inflated = this.inflated
      for (const entry of entries.values()) {
        if (entry === 'free' || !('packedIn' in entry)) continue
        const pack = state.entry(entry.packedIn)
        need(pack && pack !== 'free' && 'offset' in pack)
        if (read.has(pack.offset)) continue
        read.add(pack.offset)
        const { value: dict, stream } = await state.find(new Ref(entry.packedIn, pack.gen))
        need(stream && dict instanceof Map)
        if (hasRange(await state.decode(dict, stream))) return true
      }
      this.inflated = state.inflated
    }
    return false
  }

  private async section(offset: number): Promise<Section> {
    need(offset > 0 && offset < this.bytes.length)
    const parser = new Parser(this.bytes, offset)
    const { entries, trailer } = parser.takes('xref') ? await this.table(parser) : await this.indexStream(offset)
    const prev = trailer.get('Prev')
    need(prev === undefined || isCount(prev))
    return { offset, entries, trailer, prev }
  }

  private async table(parser: Parser) {
    const entries = new Map<number, Entry>()
    parser.skipSpace()
    while (!parser.takes('trailer')) {
      const [first, count] = [parser.count(), parser.count()]
      while (this.bytes[parser.at] === 0x20) parser.at++
      parser.lineEnd()
      need(count <= (this.bytes.length - parser.at) / 20)
      for (let num = first; num < first + count; num++, parser.at += 20) {
        const line = /^(\d{10}) (\d{5}) ([nf])( \r| \n|\r\n)$/.exec(charsOf(this.bytes.subarray(parser.at, parser.at + 20)))
        need(line && !entries.has(num))
        entries.set(num, line[3] === 'f' ? 'free' : { offset: Number(line[1]), gen: Number(line[2]) })
      }
      parser.skipSpace()
    }
    const trailer = parser.value()
    need(trailer instanceof Map)
    const more = trailer.get('XRefStm')
    if (more !== undefined) {
      // Word writes these: older readers see the table alone, so where both have an object they must agree.
      need(isCount(more))
      for (const [num, entry] of (await this.indexStream(more)).entries) {
        const held = entries.get(num)
        if (!held || held === 'free') entries.set(num, entry)
        else need(entry === 'free' || same(held, entry))
      }
    }
    return { entries, trailer }
  }

  private async indexStream(offset: number) {
    const { value: dict, stream } = await this.objectAt(offset)
    need(stream && dict instanceof Map && isName(dict.get('Type'), 'XRef'))
    const [widths, size] = [dict.get('W'), dict.get('Size')]
    need(isCount(size) && Array.isArray(widths) && widths.length === 3 && widths.every((width) => isCount(width) && width <= 7))
    const [wide, middle, narrow] = widths as number[]
    const row = wide + middle + narrow
    const index = dict.get('Index') ?? [0, size]
    need(row > 0 && Array.isArray(index) && index.length % 2 === 0 && index.every(isCount))
    const bytes = await this.decode(dict, stream)
    const entries = new Map<number, Entry>()
    let at = 0
    const field = (width: number) => {
      let value = 0
      for (const end = at + width; at < end; at++) value = value * 256 + bytes[at]
      return value
    }
    for (let pair = 0; pair < index.length; pair += 2) {
      const [first, count] = [index[pair] as number, index[pair + 1] as number]
      need(count <= (bytes.length - at) / row && entries.size + count <= MAX_ENTRIES)
      for (let num = first; num < first + count; num++) {
        const kind = wide ? field(wide) : 1
        const [a, b] = [field(middle), field(narrow)]
        need(kind <= 2 && !entries.has(num))
        entries.set(num, kind === 0 ? 'free' : kind === 1 ? { offset: a, gen: b } : { packedIn: a, index: b })
      }
    }
    need(at === bytes.length)
    return { entries, trailer: dict }
  }
}

export const isName = (value: Value | undefined, name: string) => value instanceof Name && value.name === name

function newestIndex(bytes: Uint8Array): number {
  const parser = new Parser(bytes, lastIndexOf(bytes, 'startxref'))
  need(parser.takes('startxref'))
  return parser.count()
}

/** Every index that some end in the file names, whether or not the file as it is now leads back to it. */
export function namedIndexes(bytes: Uint8Array): Set<number> {
  const named = new Set<number>()
  for (let at = bytes.indexOf(0x73); at >= 0; at = bytes.indexOf(0x73, at + 1)) {
    if (bytes[at + 1] !== 0x74 || bytes[at + 5] !== 0x78) continue // most of a file is packed, so few get past this
    const index = /^startxref[\r\n ]+(\d+)/.exec(charsOf(bytes.subarray(at, at + 64)))?.[1]
    if (index) named.add(Number(index))
  }
  return named
}

/** Whether a signature's range of bytes is written here, however its name is spelled. */
function hasRange(bytes: Uint8Array): boolean {
  for (let at = bytes.indexOf(0x2f); at >= 0; at = bytes.indexOf(0x2f, at + 1)) {
    if (bytes[at + 1] !== 0x42 && bytes[at + 1] !== 0x23) continue // B, or # for a letter written as a number
    const read = charsOf(bytes.subarray(at + 1, at + 29)).replace(/#([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    if (/^ByteRange(?![^\0\t\n\f\r ()<>[\]{}/%])/.test(read)) return true
  }
  return false
}

export function lastIndexOf(bytes: Uint8Array, word: string): number {
  const wanted = Uint8Array.from(word, (char) => char.charCodeAt(0))
  let at = bytes.lastIndexOf(wanted[0])
  while (at >= 0 && !wanted.every((byte, i) => bytes[at + i] === byte)) at = at ? bytes.lastIndexOf(wanted[0], at - 1) : -1
  need(at >= 0)
  return at
}

/** The contents of an index or object stream, which come as they are or deflated. */
async function decode(dict: Dict, stream: Uint8Array, room: number): Promise<Uint8Array> {
  const only = (value: Value | undefined) => {
    if (!Array.isArray(value)) return value ?? undefined
    need(value.length <= 1)
    return value[0] ?? undefined
  }
  const [filter, options] = [only(dict.get('Filter')), only(dict.get('DecodeParms'))]
  need(!dict.has('F')) // its contents are in another file
  if (filter === undefined) {
    need(options === undefined)
    return stream
  }
  need(isName(filter, 'FlateDecode') && (options === undefined || options instanceof Map))
  const bytes = await inflate(stream, room)
  const predictor = options?.get('Predictor') ?? 1
  if (predictor === 1) return bytes
  const columns = options?.get('Columns') ?? 1
  need(isCount(predictor) && predictor >= 10 && predictor <= 15 && isCount(columns) && columns > 0)
  need((options?.get('Colors') ?? 1) === 1 && (options?.get('BitsPerComponent') ?? 8) === 8)
  return unfilter(bytes, columns)
}

/** Hands over what this unpacks to in parts, and says how many bytes that was. */
async function unpack(stream: Uint8Array, room: number, take: (part: Uint8Array<ArrayBuffer>) => void = () => {}): Promise<number> {
  const reader = new Blob([Uint8Array.from(stream)]).stream().pipeThrough(new DecompressionStream('deflate')).getReader()
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return size
    size += value.length
    if (size > room) {
      void reader.cancel()
      throw new Unclear()
    }
    take(value)
  }
}

async function inflate(stream: Uint8Array, room: number): Promise<Uint8Array> {
  const parts: Uint8Array<ArrayBuffer>[] = []
  await unpack(stream, room, (part) => parts.push(part))
  return new Uint8Array(await new Blob(parts).arrayBuffer())
}

/** Throws unless this unpacks to exactly so many bytes, with nothing after it. */
export async function unpackTo(stream: Uint8Array, size: number) {
  need((await unpack(stream, size)) === size)
}

/** Undoes PNG's row filters. */
function unfilter(bytes: Uint8Array, columns: number): Uint8Array {
  need(bytes.length % (columns + 1) === 0)
  const rows = bytes.length / (columns + 1)
  const out = new Uint8Array(rows * columns)
  for (let row = 0; row < rows; row++) {
    const kind = bytes[row * (columns + 1)]
    need(kind <= 4)
    for (let column = 0; column < columns; column++) {
      const at = row * columns + column
      const left = column ? out[at - 1] : 0
      const up = row ? out[at - columns] : 0
      const corner = row && column ? out[at - columns - 1] : 0
      const guess = left + up - corner
      const [byLeft, byUp, byCorner] = [Math.abs(guess - left), Math.abs(guess - up), Math.abs(guess - corner)]
      const paeth = byLeft <= byUp && byLeft <= byCorner ? left : byUp <= byCorner ? up : corner
      out[at] = bytes[row * (columns + 1) + 1 + column] + [0, left, up, (left + up) >> 1, paeth][kind]
    }
  }
  return out
}
