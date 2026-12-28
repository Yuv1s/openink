import { createCms } from '../sign/cms'
import { type Dict, isCount, isName, Name, need, Ref, StrictPdf, Text, type Value } from '../sign/strict'
import { isClean, MOST_NAME, MOST_PIXELS, MOST_PIXELS_IN_ALL, MOST_TEXT } from './manifest'
import { type Drawn, dict, fieldName, fieldOf, type Looks, type Manifest, name, pictureLook, plain, sealName, sealOf, textOf, tickedLook, waitingLook } from './layer'

// One person's turn: one update after bytes that stay as they are, written here as text in one exact form (D76). Nothing
// else writes a turn, so a file is judged by writing its turns again.

/** A picture as its two streams hold it, deflated: three bytes for each pixel, and one for how solid it is. */
export interface Picture {
  width: number
  height: number
  colours: Uint8Array
  solid: Uint8Array
}
export type Filled = { id: string; on: boolean } | { id: string; text: string; picture: Picture }
export interface Turn {
  personId: string
  at: Date
  consent: string
  /** In any order. A field that isn't here stays as it was. */
  filled: Filled[]
}

export const MOST_CONSENT = 4 * 1024 // bytes
export const MOST_TURN = 16 * 1024 * 1024 // bytes
export const ROOMS = [16 * 1024, 64 * 1024] // bytes for a signature, of which it gets the first that it fits in

/** What a turn needs to know of the file it is added to. */
export interface Before {
  length: number
  index: number
  trailer: Dict
  /** The person's own fields and the place of their signature by name: the object of each, its page and its looks. */
  fields: Map<string, { num: number; page: Ref; looks?: Looks }>
}

/** The pages in their order, by their objects. Every count of them must be right, as pdf.js shows pages by the counts (D85). */
async function pagesOf(pdf: StrictPdf, root: Value | undefined) {
  interface Branch {
    count: Value | undefined
    above?: Branch
    pages: number
  }
  const branches: Branch[] = []
  const pages: Ref[] = []
  const seen = new Set<number>()
  const once = (ref: Value | undefined): ref is Ref => ref instanceof Ref && !seen.has(ref.num) && Boolean(seen.add(ref.num))
  const toVisit: { ref: Value | undefined; above?: Branch }[] = [{ ref: root }]
  while (toVisit.length) {
    const { ref, above } = toVisit.pop()!
    need(once(ref))
    const node = await pdf.dict(ref)
    if (isName(node?.get('Type'), 'Page')) {
      pages.push(ref)
      if (above) above.pages++
      continue
    }
    const held = node?.get('Kids')
    need(isName(node?.get('Type'), 'Pages') && (!(held instanceof Ref) || once(held))) // or one long list could be read for every node
    const kids = (await pdf.find(held)).value
    need(Array.isArray(kids))
    const branch: Branch = { count: node?.get('Count'), above, pages: 0 }
    branches.push(branch)
    for (const ref of kids.toReversed()) toVisit.push({ ref, above: branch })
  }
  for (const { count, above, pages } of branches.reverse()) {
    need(count === pages)
    if (above) above.pages += pages
  }
  return pages
}

/**
 * Reads the newest state of a file, for one person's turn. Their fields must be as they were sent, to the letter: what a
 * turn takes over from them is then what OpenInk wrote, whatever was done to the file since.
 */
export async function before(pdf: StrictPdf, { people, fields: all }: Manifest, personId: string): Promise<Before> {
  need(!(await pdf.refersAhead())) // a page could show this turn's own objects where nothing was to be seen
  const catalog = await pdf.dict(pdf.trailer.get('Root'))
  const form = await pdf.dict(catalog?.get('AcroForm'))
  const listed = form?.get('Fields')
  need(Array.isArray(listed))
  const [root, info, id] = ['Root', 'Info', 'ID'].map((key) => pdf.trailer.get(key))
  need(root instanceof Ref && (info === undefined || (info instanceof Ref && (await pdf.dict(info)))))
  need(id === undefined || (Array.isArray(id) && id.length === 2 && id.every((half) => half instanceof Text)))
  const held = new Map<string, { ref: Ref; dict: Dict }>()
  for (const ref of listed) {
    const field = await pdf.dict(ref)
    const called = field?.get('T')
    need(ref instanceof Ref && ref.gen === 0 && field && called instanceof Text && !called.hex && !held.has(called.raw))
    held.set(called.raw, { ref, dict: field })
  }

  const pages = await pagesOf(pdf, catalog?.get('Pages'))
  const fields: Before['fields'] = new Map()
  const isLook = async (ref: Value | undefined, { dict: wanted, bytes }: Drawn) => {
    const { value, stream } = await pdf.find(ref)
    need(value instanceof Map && stream && written(value) === written(new Map([...wanted, ['Length', bytes.length]])))
    need(stream.length === bytes.length && stream.every((byte, at) => byte === bytes[at]))
    return ref as Ref
  }
  const take = async (called: string, page: Ref | undefined, asSent: (dict: Dict, page: Ref) => Promise<[Dict, Looks?]>) => {
    const found = held.get(called)
    need(found && page)
    const [sent, looks] = await asSent(found.dict, page)
    need(written(found.dict) === written(sent))
    fields.set(called, { num: found.ref.num, page, looks })
  }
  for (const field of all.filter((one) => one.personId === personId)) {
    await take(fieldName(field), pages[field.page], async (dict, page) => {
      const looks = dict.get('AP')
      const normal = looks instanceof Map ? looks.get('N') : undefined
      const waiting = await isLook(normal instanceof Map ? normal.get('Off') : normal, waitingLook(field))
      const refs = field.type !== 'checkbox' ? { look: waiting } : { on: await isLook(normal instanceof Map ? normal.get('Yes') : undefined, tickedLook(field)), off: waiting }
      return [fieldOf(field, page, refs), refs]
    })
  }
  const person = people.find(({ id }) => id === personId)
  need(person)
  await take(sealName(person), pages[0], async (_, page) => [sealOf(person, page)]) // not signed yet
  return { length: pdf.bytes.length, index: pdf.sections[0].offset, trailer: pdf.trailer, fields }
}

/** The one way in which a value is written. Names are OpenInk's own, which are plain: another could read as several entries. */
export function written(value: Value): string {
  const called = (name: string) => {
    need(/^[A-Za-z\d.]+$/.test(name))
    return `/${name}`
  }
  if (value instanceof Name) return called(value.name)
  if (value instanceof Ref) return `${value.num} ${value.gen} R`
  if (value instanceof Text) return value.hex ? `<${value.raw}>` : `(${value.raw})`
  if (Array.isArray(value)) return `[${value.map(written).join(' ')}]`
  if (value instanceof Map) return `<<${Array.from(value, ([key, held]) => `${called(key)} ${written(held)}`).join(' ')}>>`
  return String(value)
}

const bytesOf = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0))
const RANGE = '0 ********** ********** **********'
const PICTURE = { Type: name('XObject'), Subtype: name('Image'), BitsPerComponent: 8, Filter: name('FlateDecode') }

/** The update, with room for the signature: `room` bytes that are still zero, and the range that it covers filled in. */
export function writeTurn(from: Before, { version, id, people, fields }: Manifest, turn: Turn, room: number) {
  const person = people.find((one) => one.id === turn.personId)
  if (!person) throw new Error('Nobody in this request has that ID')
  const size = from.trailer.get('Size')
  need(isCount(size))
  let next = size
  let pixels = 0
  const objects: [number, Dict | Drawn][] = []
  const add = (object: Dict | Drawn) => {
    objects.push([next, object])
    return new Ref(next++, 0)
  }
  const held = (called: string) => {
    const found = from.fields.get(called)
    need(found)
    return found
  }

  const theirs = fields.filter(({ personId }) => personId === person.id)
  const values = new Map(turn.filled.map((one) => [one.id, one]))
  need(values.size === turn.filled.length && [...values.keys()].every((id) => theirs.some((field) => field.id === id)))
  need(turn.consent.trim() && isClean(turn.consent, MOST_CONSENT, true) && new TextEncoder().encode(turn.consent).length <= MOST_CONSENT)
  need(/^\d{4}-/.test(turn.at.toISOString()))
  for (const field of theirs) {
    const filled = values.get(field.id)
    need(filled ? !('on' in filled) || filled.on || !field.required : !field.required) // what is required is there, or ticked
    if (!filled) continue
    need('on' in filled === (field.type === 'checkbox'))
    const { num, page, looks } = held(fieldName(field))
    if ('on' in filled) {
      objects.push([num, fieldOf(field, page, looks!, filled.on)])
      continue
    }
    const isText = field.type === 'text'
    need(isClean(filled.text, isText ? MOST_TEXT : MOST_NAME, isText) && filled.text.trim())
    const { width: Width, height: Height, colours, solid } = filled.picture
    need(isCount(Width) && isCount(Height) && Width > 0 && Height > 0 && Width * Height <= MOST_PIXELS)
    need((pixels += Width * Height) <= MOST_PIXELS_IN_ALL)
    const mask = add({ dict: dict({ ...PICTURE, Width, Height, ColorSpace: name('DeviceGray') }), bytes: solid })
    const picture = add({ dict: dict({ ...PICTURE, Width, Height, ColorSpace: name('DeviceRGB'), SMask: mask }), bytes: colours })
    objects.push([num, fieldOf(field, page, { look: add(pictureLook(field, picture)) }, filled.text)])
  }
  const time = `D:${turn.at.toISOString().replace(/\D/g, '').slice(0, 14)}Z`
  const signature = add(
    dict({
      Type: name('Sig'),
      Filter: name('Adobe.PPKLite'),
      SubFilter: name('ETSI.CAdES.detached'),
      ByteRange: [plain(RANGE)],
      Contents: new Text('0'.repeat(room * 2), true, 0, 0),
      M: plain(time),
      OpenInkTurn: dict({ Version: version, Request: plain(id), Person: plain(person.id), Time: plain(time), Consent: textOf(turn.consent) }),
    }),
  )
  const place = held(sealName(person))
  objects.push([place.num, sealOf(person, place.page, signature)])

  const parts: Uint8Array[] = []
  let at = from.length
  const put = (part: string | Uint8Array) => {
    const bytes = typeof part === 'string' ? bytesOf(part) : part
    parts.push(bytes)
    at += bytes.length
  }
  const places = new Map<number, number>()
  let [range, contents] = [0, 0]
  put('\n')
  for (const [num, object] of objects.sort(([a], [b]) => a - b)) {
    places.set(num, at)
    put(`${num} 0 obj\n`)
    if (object instanceof Map) {
      const text = written(object).replace(`(${RANGE})`, RANGE)
      if (num === signature.num) {
        range = at + text.indexOf(RANGE)
        contents = at + text.indexOf('/Contents <') + '/Contents '.length
      }
      put(text)
    } else {
      put(`${written(new Map([...object.dict, ['Length', object.bytes.length]]))}\nstream\n`)
      put(object.bytes)
      put('\nendstream')
    }
    put('\nendobj\n')
  }
  const index = at
  put('xref\n')
  const nums = [...places.keys()]
  for (let first = 0; first < nums.length; ) {
    let end = first + 1
    while (nums[end] === nums[end - 1] + 1) end++
    put(`${nums[first]} ${end - first}\n`)
    for (const num of nums.slice(first, end)) put(`${String(places.get(num)).padStart(10, '0')} 00000 n \n`)
    first = end
  }
  const kept = ['Root', 'Info', 'ID'].flatMap((key): [string, Value][] => (from.trailer.has(key) ? [[key, from.trailer.get(key)!]] : []))
  put(`trailer\n${written(new Map<string, Value>([['Size', next], ...kept, ['Prev', from.index]]))}\nstartxref\n${index}\n%%EOF\n`)

  need(at - from.length <= MOST_TURN)
  const update = new Uint8Array(at - from.length)
  let filledTo = 0
  for (const part of parts) {
    update.set(part, filledTo)
    filledTo += part.length
  }
  const after = contents + room * 2 + 2
  update.set(bytesOf(`0 ${contents} ${after} ${at - after}`.padEnd(RANGE.length)), range - from.length)
  /** Where the signature is in the update, its brackets included. */
  return { update, start: contents - from.length, end: after - from.length }
}

/** Puts the signature into the room that an update has for it. */
export const seal = ({ update, start }: Pick<ReturnType<typeof writeTurn>, 'update' | 'start'>, cms: Uint8Array) =>
  update.set(bytesOf(Array.from(cms, (byte) => byte.toString(16).padStart(2, '0')).join('')), start + 1)

/** Adds a person's turn to a request, signed with their key. */
export async function addTurn(pdf: Uint8Array, manifest: Manifest, turn: Turn, key: CryptoKey, chain: Uint8Array[]): Promise<Uint8Array> {
  const from = await before(await StrictPdf.open(pdf), manifest, turn.personId)
  for (const room of ROOMS) {
    const { update, start, end } = writeTurn(from, manifest, turn, room)
    const covered = new Uint8Array(pdf.length + update.length - (end - start))
    covered.set(pdf)
    covered.set(update.subarray(0, start), pdf.length)
    covered.set(update.subarray(end), pdf.length + start)
    const cms = await createCms(new Uint8Array(await crypto.subtle.digest('SHA-256', covered)), key, chain)
    if (cms.length > room) continue
    seal({ update, start }, cms)
    const signed = new Uint8Array(pdf.length + update.length)
    signed.set(pdf)
    signed.set(update, pdf.length)
    return signed
  }
  throw new Error('The signature does not fit in 64 KiB')
}
