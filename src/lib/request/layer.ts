import { type Dict, Name, need, Ref, Text, type Value } from '../sign/strict'

// What a request adds to a document (BUILDPLAN §11): its fields, and what each looks like. The base is made from this,
// a turn is written from it, and a file is judged by it, so it is said once, as the values that a strict reader finds.

export type FieldKind = 'signature' | 'initials' | 'date' | 'name' | 'text' | 'checkbox'
export interface Person {
  id: string
  name: string
  email: string
}
export interface RequestField {
  id: string
  personId: string
  type: FieldKind
  /** From 0. */
  page: number
  /** Left, bottom, right, top, in the page's own points. */
  rect: [number, number, number, number]
  /** How far the look is turned to stand upright on a turned page. */
  rotation: 0 | 90 | 180 | 270
  required: boolean
}
export interface Manifest {
  version: 1
  id: string
  title: string
  createdAt: string
  sender: Omit<Person, 'id'>
  /** In the order in which they sign. */
  people: Person[]
  fields: RequestField[]
}

/** A stream, before it is an object: its dictionary without the length, and its bytes. */
export interface Drawn {
  dict: Dict
  bytes: Uint8Array
}

export const dict = (entries: Record<string, Value>): Dict => new Map(Object.entries(entries))
export const name = (text: string) => new Name(text)
const ascii = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0))
/** Text in any language, as UTF-16 in hex, so that there is one way to write it. */
export const textOf = (text: string) =>
  new Text(`FEFF${Array.from({ length: text.length }, (_, i) => text.charCodeAt(i).toString(16).padStart(4, '0')).join('')}`.toUpperCase(), true, 0, 0)
/** Plain letters, for names that OpenInk makes up: none that would have to be escaped. */
export function plain(text: string) {
  need(/^[ -'*-[\]-~]*$/.test(text))
  return new Text(text, false, 0, 0)
}

export const fieldName = ({ personId, id }: RequestField) => `openink_${personId}_${id}`
export const sealName = ({ id }: Person) => `openink_${id}_seal`

/** The box as its reader sees it: a look that is turned by a quarter has its sides the other way round. */
export function sizeOf({ rect: [x0, y0, x1, y1], rotation }: RequestField) {
  const [w, h] = [round(x1 - x0), round(y1 - y0)]
  return rotation % 180 ? [h, w] : [w, h]
}
const round = (value: number) => Math.round(value * 1000) / 1000
const TURNS = { 0: [1, 0, 0, 1, 0, 0], 90: [0, 1, -1, 0, 0, 0], 180: [-1, 0, 0, -1, 0, 0], 270: [0, -1, 1, 0, 0, 0] }

/** Every look starts by painting its whole box white: what is under a field is never shown (D79). */
function look(field: RequestField, drawing: (w: number, h: number) => string, picture?: Ref): Drawn {
  const [w, h] = sizeOf(field)
  return {
    dict: dict({
      Type: name('XObject'),
      Subtype: name('Form'),
      BBox: [0, 0, w, h],
      Matrix: TURNS[field.rotation],
      Resources: dict(picture ? { XObject: dict({ Picture: picture }) } : {}),
    }),
    bytes: ascii(`1 g 0 0 ${w} ${h} re f ${drawing(w, h)}`),
  }
}
/** One point wide, and less on a small box, as one is on a page that is measured in larger units. */
function edge(w: number, h: number) {
  const wide = round(Math.min(1, Math.min(w, h) / 14))
  return `0.6 G ${wide} w ${round(wide / 2)} ${round(wide / 2)} ${round(w - wide)} ${round(h - wide)} re S`
}
export const waitingLook = (field: RequestField) => look(field, edge)
export const tickedLook = (field: RequestField) =>
  look(field, (w, h) => {
    const at = (x: number, y: number) => `${round(w * x)} ${round(h * y)}`
    return `${edge(w, h)} 0 G ${round(Math.min(w, h) * 0.12)} w ${at(0.2, 0.5)} m ${at(0.42, 0.25)} l ${at(0.8, 0.78)} l S`
  })
export const pictureLook = (field: RequestField, picture: Ref) => look(field, (w, h) => `q ${w} 0 0 ${h} 0 0 cm /Picture Do Q`, picture)

/** The looks that a field has, by the objects that hold them: one for a picture, and two for a tick. */
export type Looks = { look: Ref } | { on: Ref; off: Ref }

/**
 * A field, waiting or filled in. It is read-only throughout: only OpenInk fills it in, and a value from another program
 * would not be anybody's turn.
 */
export function fieldOf(field: RequestField, page: Ref, looks: Looks, value?: string | boolean): Dict {
  const shared = {
    Type: name('Annot'),
    Subtype: name('Widget'),
    T: plain(fieldName(field)),
    Rect: field.rect.map(round),
    F: 4, // printed
    P: page,
    Ff: 1, // read-only
  }
  if ('on' in looks) {
    const state = name(value === true ? 'Yes' : 'Off')
    return dict({ ...shared, FT: name('Btn'), V: state, AS: state, AP: dict({ N: dict({ Yes: looks.on, Off: looks.off }) }) })
  }
  return dict({
    ...shared,
    FT: name('Tx'),
    DA: plain('/Helv 12 Tf 0 g'),
    ...(typeof value === 'string' && { V: textOf(value) }),
    AP: dict({ N: looks.look }),
  })
}

/** Where a person's digital signature goes. It has no place on the page. */
export const sealOf = (person: Person, page: Ref, signature?: Ref): Dict =>
  dict({
    Type: name('Annot'),
    Subtype: name('Widget'),
    FT: name('Sig'),
    T: plain(sealName(person)),
    Rect: [0, 0, 0, 0],
    F: 132, // printed and locked, as in v1
    P: page,
    ...(signature && { V: signature }),
  })

export const formOf = (fields: Ref[], font: Ref): Dict =>
  dict({ Fields: fields, SigFlags: 3, DA: plain('/Helv 0 Tf 0 g'), DR: dict({ Font: dict({ Helv: font }) }) })
export const fontOf = (): Dict =>
  dict({ Type: name('Font'), Subtype: name('Type1'), BaseFont: name('Helvetica'), Encoding: name('WinAnsiEncoding') })
