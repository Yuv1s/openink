import { decodePDFRawStream, PDFContext, PDFRawStream } from '@cantoo/pdf-lib'

/** What pdf-lib keeps the unpacked bytes of a stream in. */
interface Unpacked {
  buffer: Uint8Array
  bufferLength: number
  /** What it reads from, which can be another of these. */
  stream?: Unpacked | { bufferLength?: undefined; stream?: undefined }
  ensureBuffer(size: number): Uint8Array
  decode(): Uint8Array
}

const ROOM = 2 ** 30 // bytes for one job. A file is at most 100 MB, but a few of them can unpack to more than any device has.

let left = ROOM // less than nothing once a job wanted more

/** Starts a job with all the room there is. */
export const makeRoom = (room = ROOM) => void (left = room)

/** Throws when there wasn't room for all of it. pdf-lib reads on after an error, and leaves out what it couldn't read. */
export function mustHaveFit() {
  if (left < 0) throw new Error('This PDF unpacks to more than there is room for')
}

function take(size: number) {
  left -= size
  mustHaveFit()
}

/** What is in a stream. It takes room each time, also when it was never packed, as a page can name one stream many times. */
export function unpack(stream: PDFRawStream) {
  const before = left
  const bytes = decodePDFRawStream(stream).decode()
  take(Math.max(0, bytes.length - (before - left)))
  return bytes
}

// pdf-lib has no limit of its own, and it unpacks while it loads a file too, so this is set where all its decoders grow.
const inflater = decodePDFRawStream(PDFRawStream.of(PDFContext.create().obj({ Filter: 'FlateDecode' }), new Uint8Array([0x78, 0x9c])))
const decoder = Object.getPrototypeOf(Object.getPrototypeOf(inflater)) as Unpacked
const { ensureBuffer: grow, decode } = decoder
const taken = new WeakMap<Unpacked, number>()
function charge(one: Unpacked, size: number) {
  const before = taken.get(one) ?? 0
  if (size <= before) return
  taken.set(one, size)
  take(size - before)
}
decoder.ensureBuffer = function (size) {
  if (size <= this.buffer.length) return this.buffer
  // What it asked for, not what it gets, which is up to twice that and never less than 512: a locked file has a decoder for each short text.
  // What it then fills without asking is charged at the end.
  charge(this, size)
  try {
    return grow.call(this, size)
  } catch (error) {
    left = -1 // the device has less than that
    throw error
  }
}
/** What is in a decoder by now, and in those it reads from. */
function chargeAll(one: Unpacked['stream']) {
  if (one?.bufferLength === undefined) return
  charge(one, one.bufferLength)
  chargeAll(one.stream)
}
decoder.decode = function () {
  const bytes = decode.call(this)
  chargeAll(this)
  return bytes
}
