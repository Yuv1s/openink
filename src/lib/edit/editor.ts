import { createStore } from 'zustand/vanilla'
import { beforeClosing, getEdit, saveEdit, StoreError, type PictureRecord } from '../store'
import { applyStep, invertStep, MOST_STEPS, passNext, type Content, type Item, type Place, type Step } from './items'
import type { DateFormat, FontName } from './text'

export interface Editing {
  /** 'elsewhere' while another tab edits the document, 'stopped' once nothing more can be saved from this page. */
  mode: 'opening' | 'edit' | 'elsewhere' | 'stopped'
  items: Item[]
  undo: Step[]
  redo: Step[]
  /** blob: URLs, by picture id. */
  pictures: ReadonlyMap<string, string>
  /** The ids of the chosen items. */
  selected: string[]
  /** Every change is on the device. */
  saved: boolean
  /** Why the last changes aren't saved, or were left out ('changed'). The next save that works clears it. */
  problem?: unknown
}

/** What can change about an item. Only what it already has of `props`. */
export type Change = Partial<Place> & {
  locked?: boolean
  props?: { ink?: string; idLine?: boolean; text?: string; format?: DateFormat; font?: FontName }
}

/** Something to add to a page. `png` is the picture it shows, if it shows one. */
export interface Adding {
  place: Place
  content: Content
  png?: Blob
}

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
    selected: [],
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
    setState({ items, undo, redo, pictures, selected: [], saved: true })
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

  /** The items as they are now, and those of the chosen ones that are still there. */
  const show = (items: Item[], selected = getState().selected) => ({
    items,
    selected: selected.filter((id) => items.some((item) => item.id === id)),
  })

  const commit = (step: Step, selected?: string[]) => {
    const { items, undo } = getState()
    changed({ ...show(applyStep(items, step), selected), undo: [...undo, step].slice(-MOST_STEPS), redo: [] })
  }

  const add = (adds: readonly Adding[], select: boolean) => {
    const { mode, items, pictures } = getState()
    if (mode !== 'edit' || !adds.length) return
    const known = new Map(pictures)
    for (const { content, png } of adds) {
      if (!png || !('pictureId' in content.props) || known.has(content.props.pictureId)) continue
      const id = content.props.pictureId
      newPictures.push({ id, png, documentId })
      known.set(id, URL.createObjectURL(png))
    }
    if (known.size > pictures.size) setState({ pictures: known })
    const step = adds.map(({ place, content }, n) => ({ at: items.length + n, after: { ...place, ...content, id: crypto.randomUUID() } }))
    commit(step, select ? step.map(({ after }) => after.id) : [])
  }

  const travel = (from: 'undo' | 'redo', to: 'undo' | 'redo') => {
    const { mode, items, [from]: steps, [to]: others } = getState()
    const step = steps.at(-1)
    if (mode !== 'edit' || !step) return
    const now = applyStep(items, from === 'undo' ? invertStep(step) : step)
    changed({ ...show(now), [from]: steps.slice(0, -1), [to]: [...others, step] })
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

    /** The stored revision that what is shown was read from, or last saved as. */
    get revision() {
      return revision
    },

    select: (selected: string[]) => setState({ selected }),

    /** Adds something to a page, and selects it. `png` is the picture it shows, if it shows one. */
    place: (place: Place, content: Content, png?: Blob) => add([{ place, content, png }], true),

    /** Adds all of these as one step, with none of them selected. */
    placeAll: (adds: readonly Adding[]) => add(adds, false),

    /**
     * Makes item `id` what is written, and selects it: adds it, changes it, or takes it away (undefined). While `held`,
     * it all goes in the step it began with, which is gone again where that leaves nothing changed.
     */
    write(id: string, after: Item | undefined, held: boolean) {
      const { mode, items, undo, redo } = getState()
      const now = items.findIndex((item) => item.id === id)
      const before: Item | undefined = items[now]
      if (mode !== 'edit' || before?.locked || !(before || after)) return
      const last = undo.at(-1)
      const began = held && !redo.length && last?.length === 1 && (last[0].after ?? last[0].before)?.id === id && last[0].after === before ? last[0] : undefined
      const patch = { at: before ? now : (began?.at ?? items.length), before, after }
      if (!began) return commit([patch], [id])
      const longer = began.before || after ? [[{ ...patch, before: began.before }]] : []
      changed({ ...show(applyStep(items, [patch]), [id]), undo: [...undo.slice(0, -1), ...longer] })
    },

    /**
     * Changes items, by id, as one step to undo. While they are `held`, as a key is or a text being typed, further
     * changes to the same ones are part of that step. A locked item is left as it is, until this unlocks it.
     */
    change(changes: Readonly<Record<string, Change>>, held = false) {
      const { mode, items, undo, redo } = getState()
      if (mode !== 'edit') return
      const step = items.flatMap((before, at) => {
        const change = changes[before.id]
        if (!change || (before.locked && change.locked === undefined)) return []
        const { props, ...rest } = change
        return [{ at, before, after: { ...before, ...rest, props: { ...before.props, ...props } } as Item }]
      })
      // What changes nothing is no step, and leaves what there is to redo. One that changes some keeps them all, so a held key's step stays the same length.
      const unchanged = ({ before }: { before: Item }) => {
        const { props = {}, ...rest } = changes[before.id]
        return same(rest, before) && same(props, before.props)
      }
      if (step.every(unchanged)) return
      const last = undo.at(-1)
      // With something to redo, the last step is one that undo came back to, and not part of this.
      const goesOn =
        held && !redo.length && last?.length === step.length && step.every(({ before }, n) => last[n].before && last[n].after === before)
      if (!goesOn) return commit(step)
      const longer = step.map((patch, n) => ({ ...patch, before: last[n].before }))
      changed({ items: applyStep(items, step), undo: [...undo.slice(0, -1), longer], redo: [] })
    },

    /** Puts a copy of each of these items at its new place, in front of everything, and selects the copies. */
    duplicate(places: Readonly<Record<string, Place>>) {
      const { mode, items } = getState()
      if (mode !== 'edit') return
      const copies = items
        .filter(({ id }) => places[id])
        .map((item): Item => ({ ...item, ...places[item.id], id: crypto.randomUUID(), locked: false }))
      if (!copies.length) return
      commit(
        copies.map((after, n) => ({ at: items.length + n, after })),
        copies.map(({ id }) => id),
      )
    },

    /** Puts a copy of an item at each of these places, in front of everything, as one step. What is chosen stays. */
    copyTo(id: string, places: readonly Place[]) {
      const { mode, items } = getState()
      const item = items.find((item) => item.id === id)
      if (mode !== 'edit' || !item || !places.length) return
      commit(places.map((place, n) => ({ at: items.length + n, after: { ...item, ...place, id: crypto.randomUUID(), locked: false } })))
    },

    /** Deletes those of these items that aren't locked. */
    remove(ids: readonly string[]) {
      const { mode, items } = getState()
      if (mode !== 'edit') return
      const step = items.flatMap((before, at) => (ids.includes(before.id) && !before.locked ? [{ at, before }] : []))
      if (step.length) commit(step.toReversed()) // the last one first, so every place still holds
    },

    /** Puts an item in front of the next one it overlaps, or behind it (-1). */
    order(id: string, by: 1 | -1) {
      const { mode, items } = getState()
      const step = mode === 'edit' ? passNext(items, id, by) : undefined
      if (step && !step[0].before?.locked) commit(step)
    },

    undo: () => travel('undo', 'redo'),
    redo: () => travel('redo', 'undo'),

    /** Tries again to save what couldn't be saved. */
    retry: flush,

    dismiss: () => setState({ problem: undefined }),

    /** Saves what is left, and lets another tab edit. What can't be saved yet stays, for openEditor and saveLeft. */
    async close() {
      left.set(documentId, editor)
      setState({ selected: [] })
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

// Near enough for a place that went through a turned page and back.
const same = (change: object, item: object) =>
  Object.entries(change).every(([key, value]) => {
    const was = (item as Record<string, unknown>)[key]
    return typeof value === 'number' && typeof was === 'number' ? Math.abs(value - was) < 1e-6 : Object.is(value, was)
  })
