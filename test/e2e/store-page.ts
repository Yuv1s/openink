import { openDB } from 'idb'
import { openEditor, type Editor } from '../../src/lib/edit/editor'
import * as store from '../../src/lib/store'

declare global {
  interface Window {
    store: typeof store
    openEditor: typeof openEditor
    editor: Editor
    // Errors don't cross page.evaluate whole, so the tests read the reason this way.
    reasonOf(run: () => Promise<unknown>): Promise<string>
    bytesOf(blob: Blob): Promise<number[]>
    counts(): Promise<{ sources: number; documents: number; history: number; pictures: number }>
    filed(): Promise<{ blobs: string[]; waiting: string[]; files: string[] }>
    blobsIn(value: unknown, at: string): string[]
  }
}

window.store = store
window.openEditor = openEditor
window.reasonOf = (run) =>
  run().then(
    () => 'none',
    (error: unknown) => (error instanceof store.StoreError ? error.reason : `other: ${String(error)}`),
  )
window.bytesOf = async (blob) => Array.from(new Uint8Array(await blob.arrayBuffer()))

// Read straight from the database, past the store, so a stray record can't hide.
window.counts = () =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open('openink')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const tx = request.result.transaction(['sources', 'documents', 'history', 'pictures'])
      const [sources, documents, history, pictures] = ['sources', 'documents', 'history', 'pictures'].map((name) =>
        tx.objectStore(name).count(),
      )
      tx.oncomplete = () => {
        request.result.close()
        resolve({ sources: sources.result, documents: documents.result, history: history.result, pictures: pictures.result })
      }
    }
  })

window.blobsIn = (value, at) =>
  value instanceof Blob ? [at] : value instanceof Object && !ArrayBuffer.isView(value) ? Object.entries(value).flatMap(([name, value]) => window.blobsIn(value, `${at}.${name}`)) : []

// The same for files: where a Blob is, in any store, which records are still to be moved, and the PDFs that are apart.
window.filed = async () => {
  const db = await openDB('openink')
  const blobs: string[] = []
  for (const name of db.objectStoreNames) for (const key of await db.getAllKeys(name)) blobs.push(...window.blobsIn(await db.get(name, key), `${name} ${key}`))
  const [waiting, files] = [await db.getAllKeys('blobs'), await db.getAllKeys('files')]
  db.close()
  return { blobs, waiting: waiting.map(String), files: files.map(String) }
}
