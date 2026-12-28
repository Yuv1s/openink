import { need } from '../sign/strict'
import { judgeRequest } from './judge'
import { addTurn, type Picture, type Turn } from './turn'

/** A picture as a canvas gives it: red, green, blue and how solid it is, for each pixel. */
export interface Pixels {
  width: number
  height: number
  data: Uint8ClampedArray
}
/** One person's turn as the page asks for it, on a file that holds a request. */
export interface Signing {
  pdf: Uint8Array
  turn: Omit<Turn, 'filled'> & { filled: ({ id: string; on: boolean } | { id: string; text: string; pixels: Pixels })[] }
  privateKey: CryptoKey
  /** DER, the signer's first. */
  certificateChain: Uint8Array[]
}

const deflated = async (bytes: Uint8Array<ArrayBuffer>) =>
  new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer())

async function pictureOf({ width, height, data }: Pixels): Promise<Picture> {
  const [colours, solid] = [new Uint8Array(width * height * 3), new Uint8Array(width * height)]
  for (let at = 0; at < solid.length; at++) {
    colours.set(data.subarray(at * 4, at * 4 + 3), at * 3)
    solid[at] = data[at * 4 + 3]
  }
  return { width, height, colours: await deflated(colours), solid: await deflated(solid) }
}

/** Adds a turn to a request that is as it should be, and gives it back only when it still is. */
export async function signTurn({ pdf, turn, privateKey, certificateChain }: Signing): Promise<{ pdf: Uint8Array }> {
  const was = await judgeRequest(pdf)
  if (!was) throw new Error('This file is not a request')
  const filled = await Promise.all(turn.filled.map(async (one) => ('on' in one ? one : { id: one.id, text: one.text, picture: await pictureOf(one.pixels) })))
  const signed = await addTurn(pdf, was.manifest, { ...turn, filled }, privateKey, certificateChain)
  need((await judgeRequest(signed))?.turns.length === was.turns.length + 1)
  return { pdf: signed }
}
