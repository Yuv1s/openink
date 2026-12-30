// The few parts of Cloudflare's runtime that this server uses.
declare module 'cloudflare:workers' {
  export interface Storage {
    kv: {
      get<T>(key: string): T | undefined
      put(key: string, value: unknown): void
      delete(key: string): boolean
      list(options: { prefix: string }): Iterable<[string, unknown]>
    }
    sql: { databaseSize: number }
    transactionSync<T>(work: () => T): T
    getAlarm(): Promise<number | null>
    setAlarm(time: number): Promise<void>
    deleteAll(): Promise<void>
    sync(): Promise<void>
  }

  export class DurableObject<Env> {
    constructor(ctx: { storage: Storage }, env: Env)
    protected ctx: { storage: Storage }
    protected env: Env
  }

  /** Calls to an object go over the network, so every method gives a promise. */
  export interface Namespace<T> {
    getByName(name: string): { [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never }
  }
}

interface Uint8Array {
  toHex(): string // in the runtime, not yet in TypeScript's ES2023
}
