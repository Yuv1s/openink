import * as store from '../../src/lib/store'

declare global {
  interface Window {
    store: typeof store
    // Errors don't cross page.evaluate whole, so the tests read the reason this way.
    reasonOf(run: () => Promise<unknown>): Promise<string>
    bytesOf(blob: Blob): Promise<number[]>
    counts(): Promise<{ sources: number; documents: number }>
  }
}

window.store = store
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
      const tx = request.result.transaction(['sources', 'documents'])
      const sources = tx.objectStore('sources').count()
      const documents = tx.objectStore('documents').count()
      tx.oncomplete = () => {
        request.result.close()
        resolve({ sources: sources.result, documents: documents.result })
      }
    }
  })
