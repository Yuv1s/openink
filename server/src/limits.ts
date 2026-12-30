const KB = 1024
const MB = 1024 * KB
const GB = 1024 * MB
export const DAY = 24 * 60 * 60 * 1000

/** What the server takes, in sealed bytes (BUILDPLAN, Phase 8). The app's courier holds the same numbers. */
export const LIMITS = {
  file: 25 * MB,
  turn: 16 * MB,
  envelope: 40 * MB,
  parts: 11,
  days: 30,
  /** What each part counts for on top of its bytes, for the database itself. */
  overhead: 64 * KB,
  /** A value can be 8 MB on Cloudflare, and about 2 MB in the runtime for tests. */
  piece: MB,
  /** Objects can share one process of 128 MB. */
  uploads: 60 * MB,
  /** How long an upload may take: this many ms, and a second more for each `pace` bytes that have arrived. */
  start: 20_000,
  pace: 50 * KB,
  idle: 30_000,
  /** What counts for a day, with the overhead. A block is the IPv6 /48 that one customer can have. */
  perNetwork: { links: 20, bytes: 100 * MB },
  perBlock: { links: 100, bytes: 500 * MB },
  networks: 20_000,
  /** The free plan has 5 GB. Links stop first, so that signed copies can still come back. */
  total: { link: 4 * GB, turn: 4.5 * GB },
  /** Days that an ended envelope still counts, for its deletion to work. */
  grace: 3,
}

/** Tests move it. */
export const clock = { now: () => Date.now() }

/** The first 48 bits of an IPv6 network. An IPv4 one is its own. */
export const blockOf = (network: string) => (network.includes(':') ? network.split(':', 3).join(':') : network)

export const today = () => Math.floor(clock.now() / DAY)
