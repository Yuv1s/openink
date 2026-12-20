import { createStore } from 'zustand/vanilla'
import { beforeClosing, getEdit, saveEdit, StoreError, type PictureRecord } from '../store'
import { applyStep, invertStep, MOST_STEPS, type Content, type Item, type Place, type Step } from './items'
import type { DateFormat } from './text'

export interface Editing {
  /** 'elsewhere' while another tab edits the document, 'stopped' once nothing more can be saved from this page. */
  mode: 'opening' | 'edit' | 'elsewhere' | 'stopped'
  items: Item[]
  undo: Step[]
  redo: Step[]
  /** blob: URLs, by picture id. */
  pictures: ReadonlyMap<string, string>
  selected?: string
  /** Every change is on the device. */
  saved: boolean
  /** Why the last changes aren't saved, or were left out ('changed'). The next save that works clears it. */
  problem?: unknown
}

/** What can change about an item. Only what it already has of `props`. */
export type Change = Partial<Place> & { props?: { ink?: string; idLine?: boolean; text?: string; format?: DateFormat } }

export type Editor = ReturnType<typeof startEditor>

// Closed, but with their last changes perhaps not saved, by document id.
const left = new Map<string, Editor>()

/** The editor of one stored document: the one it was left with, while that has changes that couldn't be saved. */
export function openEditor(documentId: string): Editor {
  const editor = left.get(documentId) ?? startEditor(documentId)
  left.delete(documentId)
  return editor
}

/** Tries again to save what documents were left with, as there may be room for it now. */
export const saveLeft = () => Promise.all([...left.values()].map((editor) => editor.close()))

/**
 * Edits one stored document (D12). Every change shows at once and is then saved, with its undo history, one write at a
 * time; changes made during a write go together in the next. One tab edits a document at a time, by a Web Lock: the
 * others read it, and take over when that tab lets go.
 */
function startEditor(documentId: string) {
  const state = createStore<Editing>(() => ({
    mode: 'opening',
    items: [],
    undo: [],
    redo: [],
    pictures: new Map(),
    saved: true,
  }))
  const { getState, setState } = state
  let revision = 0
  let unsaved = false
  let newPictures: PictureRecord[] = []
  let saving: Promise<void> | undefined
  let closed = false
  let mode: Editing['mode'] = 'opening'
  let updating = false // the mode shown is 'stopped' then, whatever it turns into meanwhile
  const setMode = (next: Editing['mode']) => {
    mode = next
    setState({ mode: updating ? 'stopped' : mode })
  }
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  const leaving = new AbortController()

  const load = async () => {
    const edit = await getEdit(documentId)
    if (!edit) throw new StoreError('gone')
    if (closed) return
    const pictures = new Map(getState().pictures)
    for (const { id, png } of edit.pictures) if (!pictures.has(id)) pictures.set(id, URL.createObjectURL(png))
    const { items, undo, redo } = edit
    revision = edit.revision
    unsaved = false
    newPictures = []
    setState({ items, undo, redo, pictures, selected: undefined, saved: true })
  }

  const save = async () => {
    while (unsaved) {
      unsaved = false
      const { items, undo, redo } = getState()
      const pictures = newPictures
      newPictures = []
      try {
        revision = await saveEdit(documentId, revision, { items, undo, redo, pictures })
      } catch (error) {
        unsaved = true
        newPictures = [...pictures, ...newPictures]
        return saveFailed(error)
      }
    }
    setState({ saved: true, problem: undefined })
  }

  // What isn't saved stays on screen to be tried again, unless the stored document moved on or can't be written any more.
  const saveFailed = async (error: unknown) => {
    const reason = error instanceof StoreError ? error.reason : undefined
    if (reason === 'changed') await load().catch(() => setMode('stopped'))
    if (reason === 'outdated' || reason === 'gone') setMode('stopped')
    setState({ problem: error })
  }

  const flush = () => (saving ??= save().finally(() => (saving = undefined)))

  const changed = (next: Partial<Editing>) => {
    setState({ ...next, saved: false })
    unsaved = true
    void flush()
  }

  const commit = (step: Step, selected?: string) => {
    const { items, undo } = getState()
    changed({ items: applyStep(items, step), undo: [...undo, step].slice(-MOST_STEPS), redo: [], selected })
  }

  const travel = (from: 'undo' | 'redo', to: 'undo' | 'redo') => {
    const { mode, items, selected, [from]: steps, [to]: others } = getState()
    const step = steps.at(-1)
    if (mode !== 'edit' || !step) return
    const now = applyStep(items, from === 'undo' ? invertStep(step) : step)
    const still = now.some(({ id }) => id === selected)
    changed({ items: now, [from]: steps.slice(0, -1), [to]: [...others, step], selected: still ? selected : undefined })
  }

  const find = (id: string) => {
    const { mode, items } = getState()
    const at = mode === 'edit' ? items.findIndex((item) => item.id === id) : -1
    return at < 0 ? undefined : { at, before: items[at] }
  }

  const edit = async () => {
    await load()
    if (!closed) setMode('edit')
    await released
  }
  const start = async () => {
    const { locks } = navigator
    if (!locks) return edit() // the revision check alone keeps the data safe then (D35)
    const name = `openink-document-${documentId}`
    const mine = await locks.request(name, { ifAvailable: true }, async (lock) => {
      if (lock) await edit()
      return lock !== null
    })
    if (mine || closed) return
    await load()
    if (!closed) setMode('elsewhere')
    await locks.request(name, { signal: leaving.signal }, edit) // reads it again, as the other tab left it
  }
  start().catch((error: unknown) => {
    if (closed) return
    setMode('stopped')
    setState({ problem: error })
  })

  // A change that can still be saved, once there is room.
  const waiting = () => unsaved && mode === 'edit'

  // An update closes the storage for good (D31), so no change may start after the last save.
  const dontWait = beforeClosing(
    async () => {
      updating = true
      setMode(mode)
      await flush()
      return !waiting()
    },
    () => {
      updating = false
      setMode(mode)
    },
  )
  const warn = (event: BeforeUnloadEvent) => {
    if (!getState().saved) event.preventDefault()
  }
  window.addEventListener('beforeunload', warn)

  const editor = {
    state,

    select: (selected?: string) => setState({ selected }),

    /** Adds something to a page, and selects it. `png` is the picture it shows, if it shows one. */
    place(place: Place, content: Content, png?: Blob) {
      const { mode, items, pictures } = getState()
      if (mode !== 'edit') return
      if (png && 'pictureId' in content.props && !pictures.has(content.props.pictureId)) {
        const id = content.props.pictureId
        newPictures.push({ id, png, documentId })
        setState({ pictures: new Map(pictures).set(id, URL.createObjectURL(png)) })
      }
      const after: Item = { ...place, ...content, id: crypto.randomUUID() }
      commit([{ at: items.length, after }], after.id)
    },

    /** Changes an item. While it is `held`, as a key is or a text being typed, its changes are one step to undo. */
    change(id: string, { props, ...place }: Change, held = false) {
      const found = find(id)
      if (!found) return
      const { items, undo, redo } = getState()
      const last = undo.at(-1)
      const after = { ...found.before, ...place, props: { ...found.before.props, ...props } } as Item
      // With something to redo, the last step is one that undo came back to, and not part of this.
      if (held && !redo.length && last?.length === 1 && last[0].before && last[0].after === found.before) {
        const step = [{ ...last[0], after }]
        changed({ items: applyStep(items, [{ ...found, after }]), undo: [...undo.slice(0, -1), step], redo: [] })
      } else commit([{ ...found, after }], id)
    },

    remove(id: string) {
      const found = find(id)
      if (found) commit([found])
    },

    undo: () => travel('undo', 'redo'),
    redo: () => travel('redo', 'undo'),

    /** Tries again to save what couldn't be saved. */
    retry: flush,

    dismiss: () => setState({ problem: undefined }),

    /** Saves what is left, and lets another tab edit. What can't be saved yet stays, for openEditor and saveLeft. */
    async close() {
      left.set(documentId, editor)
      setState({ selected: undefined })
      await flush()
      if (left.get(documentId) !== editor || waiting()) return
      left.delete(documentId)
      closed = true
      leaving.abort()
      dontWait()
      window.removeEventListener('beforeunload', warn)
      for (const url of getState().pictures.values()) URL.revokeObjectURL(url)
      release()
    },
  }
  return editor
}
