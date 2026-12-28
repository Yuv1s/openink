import { createStore } from 'zustand/vanilla'
import { beforeClosing, getEdit, isGone, saveEdit, StoreError, type PageRecord, type PictureRecord, type SourceRecord } from '../store'
import { applyPatches, fillStep, invertPatches, MOST_STEPS, passNext, type Asking, type Content, type Item, type Patch, type Place, type Step } from './items'
import { samePages, type PageChange } from './pages'
import type { DateFormat, FontName } from './text'

export interface Editing {
  /**
   * 'arranging' while a change of the pages is got ready, and nothing else can change. 'elsewhere' while another tab
   * edits the document, 'stopped' once nothing more can be saved from this page.
   */
  mode: 'opening' | 'edit' | 'arranging' | 'elsewhere' | 'stopped'
  pages: PageRecord[]
  items: Item[]
  /** What is filled in on the PDF's own form, by the field's whole name. The others are as the file has them (D70). */
  values: ReadonlyMap<string, string>
  /** Who is asked to sign, in that order. */
  people: readonly Asking[]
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
  props?: { ink?: string; idLine?: boolean; text?: string; format?: DateFormat; font?: FontName; personId?: string; required?: boolean }
}

/** Something to add to a page. `png` is the picture it shows, if it shows one. */
export interface Adding {
  place: Place
  content: Content
  png?: Blob
}

export type Editor = ReturnType<typeof startEditor>

/**
 * Gets these pages ready to be shown, with files that may not be stored yet, calls `now`, which has the editor go over to them, and shows them in the same
 * moment. Where it rejects, everything stays as it is.
 */
export type ShowPages = (pages: PageRecord[], files: readonly SourceRecord[], now: () => void) => Promise<void>

/** The document can't be shown with its pages changed, so they weren't. Its cause says why. */
export class PagesError extends Error {}

// Closed, but with their last changes perhaps not saved, by document id.
const left = new Map<string, Editor>()

/**
 * The editor of one stored document: the one it was left with, while that has changes that couldn't be saved. `pages` are
 * the ones on the screen, and `show` is asked for others.
 */
export function openEditor(documentId: string, pages: PageRecord[], show: ShowPages): Editor {
  const known = left.get(documentId)
  left.delete(documentId)
  known?.attach(pages, show)
  return known ?? startEditor(documentId, pages, show)
}

/** Tries again to save what documents were left with, as there may be room for it now. */
export const saveLeft = () => Promise.all([...left.values()].map((editor) => editor.close()))

/**
 * Edits one stored document (D12). Every change shows at once and is then saved, with its undo history, one write at a
 * time; changes made during a write go together in the next. One tab edits a document at a time, by a Web Lock: the
 * others read it, and take over when that tab lets go.
 */
function startEditor(documentId: string, onScreen: PageRecord[], showPages?: ShowPages) {
  const state = createStore<Editing>(() => ({
    mode: 'opening',
    pages: onScreen,
    items: [],
    values: new Map(),
    people: [],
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
  let newFiles: SourceRecord[] = [] // until they are saved, as they are needed to show the pages
  let saving: Promise<void> | undefined
  let arranging: Promise<void> | undefined
  let filling: Step | undefined // the last one of the field that is being filled in
  let closed = false
  let mode: Editing['mode'] = 'opening'
  let unshown = false // stopped as its pages couldn't be shown, and as good as ever once they can
  let updating = false // the mode shown is 'stopped' then, whatever it turns into meanwhile
  const setMode = (next: Editing['mode']) => {
    mode = next
    setState({ mode: updating ? 'stopped' : mode })
  }
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  const leaving = new AbortController()

  /** Has nothing be changed while `work` runs. */
  const hold = async (work: () => Promise<void>) => {
    const holds = mode === 'edit'
    if (holds) setMode('arranging')
    try {
      await work()
    } finally {
      if (holds && mode === 'arranging') setMode('edit')
    }
  }

  /** Goes over to these pages once they can be shown (D68). `commit` is what changes with them. */
  const goTo = async (pages: PageRecord[], commit: () => void, added: readonly SourceRecord[] = []) => {
    if (!showPages || samePages(pages, onScreen)) return commit()
    const show = showPages
    await show(pages, [...newFiles, ...added], () => {
      commit()
      if (show === showPages) onScreen = pages
    })
  }

  const load = async () => {
    const edit = await getEdit(documentId)
    if (!edit) throw new StoreError('gone')
    if (closed) return
    const { pages, items, people = [], undo, redo } = edit
    await goTo(pages, () => {
      if (closed) return
      const pictures = new Map(getState().pictures)
      for (const { id, png } of edit.pictures) if (!pictures.has(id)) pictures.set(id, URL.createObjectURL(png))
      revision = edit.revision
      unsaved = false
      newPictures = []
      newFiles = []
      const values = new Map(Object.entries(edit.formValues))
      setState({ pages, items, values, people, undo, redo, pictures, selected: [], saved: true })
    })
  }

  const save = async () => {
    while (unsaved) {
      unsaved = false
      const { pages, items, values, people, undo, redo } = getState()
      const formValues = Object.fromEntries(values)
      const pictures = newPictures
      const sources = newFiles
      newPictures = []
      try {
        revision = await saveEdit(documentId, revision, { pages, items, formValues, people, undo, redo, pictures, sources })
        newFiles = newFiles.filter((file) => !sources.includes(file))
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
    if (reason === 'changed') await hold(load).catch(() => setMode('stopped'))
    if (reason === 'outdated' || reason === 'gone') {
      unshown = false
      setMode('stopped')
    }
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

  const commit = (step: Patch<Item>[], selected?: string[]) => {
    const { items, undo } = getState()
    changed({ ...show(applyPatches(items, step), selected), undo: [...undo, step].slice(-MOST_STEPS), redo: [] })
  }

  /**
   * Changes the pages, to what `make` gives for the document as it is once everything before that is saved, with a file
   * that was `added` for it. Whether it did.
   */
  const rearrange = async (make: () => (Partial<Editing> & { pages: PageRecord[] }) | undefined, added: readonly SourceRecord[] = []) => {
    // An added file can be ready only after the document was left, when another tab may be editing it.
    if (getState().mode !== 'edit' || closed || left.has(documentId)) return false
    let done = false
    const work = hold(async () => {
      await saving
      const next = mode === 'arranging' ? make() : undefined // the last save can have stopped it
      if (!next) return
      const commit = () => {
        newFiles = [...newFiles, ...added]
        changed(next)
        done = true
      }
      await goTo(next.pages, commit, added)
    })
    await (arranging = work.catch((cause: unknown) => setState({ problem: new PagesError('The pages stay as they were', { cause }) })))
    return done
  }

  const add = (all: readonly Adding[], select: boolean) => {
    const { mode, items, pictures, people } = getState()
    // An undo can take somebody off the list while a field for them is in hand.
    const adds = all.filter(({ content }) => content.type !== 'ask' || people.some(({ id }) => id === content.props.personId))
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
    const last = getState()[from].at(-1)
    if (getState().mode !== 'edit' || !last) return
    const make = () => {
      const { pages, items, values, [from]: steps, [to]: others } = getState()
      if (steps.at(-1) !== last) return undefined // another tab changed it meanwhile
      const go = <T>(list: T[], patches: Patch<T>[]) => applyPatches(list, from === 'undo' ? invertPatches(patches) : patches)
      const moved = { [from]: steps.slice(0, -1), [to]: [...others, last] }
      if (Array.isArray(last)) return { pages, ...show(go(items, last)), ...moved }
      if ('field' in last) return { pages, values: withValue(values, last.field, from === 'undo' ? last.before : last.after), ...moved }
      if ('people' in last) return { pages, people: last.people[from === 'undo' ? 'before' : 'after'], ...show(go(items, last.items)), ...moved }
      return { pages: go(pages, last.pages), ...show(go(items, last.items)), ...moved }
    }
    if ('pages' in last) void rearrange(make)
    else changed(make()!)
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
  const waiting = () => unsaved && (unshown || mode === 'edit' || mode === 'arranging')

  // An update closes the storage for good (D31), so no change may start after the last save.
  const dontWait = beforeClosing(
    async () => {
      updating = true
      setMode(mode)
      await arranging
      await flush()
      return !waiting()
    },
    () => {
      updating = false
      setMode(mode)
    },
  )
  const warn = (event: BeforeUnloadEvent) => {
    if (!isGone() && (!getState().saved || mode === 'arranging')) event.preventDefault()
  }
  window.addEventListener('beforeunload', warn)

  const editor = {
    state,

    /** The stored revision that what is shown was read from, or last saved as. */
    get revision() {
      return revision
    },

    /** Is told what is on the screen, and what to ask for other pages, in place of what it was left with. */
    attach(pages: PageRecord[], show: ShowPages) {
      onScreen = pages
      showPages = show
      const before = arranging
      arranging = (async () => {
        await before
        await hold(() =>
          goTo(getState().pages, () => {
            if (!unshown) return
            unshown = false
            setMode('edit')
            void flush() // what it was left with
          }),
        )
      })().catch((problem: unknown) => {
        unshown ||= mode === 'edit' // and not one that another tab has
        setMode('stopped')
        setState({ problem })
      })
    },

    /** Changes the pages, as one step, with the file they come from when it is new. Whether it did. */
    arrange: (change: PageChange, added?: SourceRecord) =>
      rearrange(() => {
        const { pages, items, undo } = getState()
        const step = change(pages, items)
        return step && { pages: applyPatches(pages, step.pages), ...show(applyPatches(items, step.items)), undo: [...undo, step].slice(-MOST_STEPS), redo: [] }
      }, added && [added]),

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
      const last = itemsStep(undo)
      const began = held && !redo.length && last?.length === 1 && (last[0].after ?? last[0].before)?.id === id && last[0].after === before ? last[0] : undefined
      const patch = { at: before ? now : (began?.at ?? items.length), before, after }
      if (!began) return commit([patch], [id])
      const longer = began.before || after ? [[{ ...patch, before: began.before }]] : []
      changed({ ...show(applyPatches(items, [patch]), [id]), undo: [...undo.slice(0, -1), ...longer] })
    },

    /**
     * Fills in a field of the PDF's own form, by its whole name, or leaves it as the file has it (undefined). While
     * `held`, further changes to the same one are part of that step.
     */
    fill(field: string, after: string | undefined, held = false) {
      const { mode, values, undo, redo } = getState()
      const before = values.get(field)
      if (mode !== 'edit' || after === before) return
      // With something to redo, the last step is one that undo came back to, and not part of this.
      const steps = fillStep(undo, { field, before, after }, held && !redo.length && undo.at(-1) === filling)
      filling = steps.length < undo.length ? undefined : steps.at(-1) // not the step before, where that left nothing changed
      changed({ values: withValue(values, field, after), undo: steps, redo: [] })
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
      const last = itemsStep(undo)
      // With something to redo, the last step is one that undo came back to, and not part of this.
      const goesOn =
        held && !redo.length && last?.length === step.length && step.every(({ before }, n) => last[n].before && last[n].after === before)
      if (!goesOn) return commit(step)
      const longer = step.map((patch, n) => ({ ...patch, before: last[n].before }))
      changed({ items: applyPatches(items, step), undo: [...undo.slice(0, -1), longer], redo: [] })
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

    /** Changes who is asked to sign, as one step. The fields of anybody who no longer is go too. */
    ask(after: readonly Asking[]) {
      const { mode, items, people: before, undo } = getState()
      if (mode !== 'edit' || JSON.stringify(after) === JSON.stringify(before)) return
      const goes = (item: Item) => item.type === 'ask' && !after.some(({ id }) => id === item.props.personId)
      const step = { people: { before, after }, items: items.flatMap((item, at) => (goes(item) ? [{ at, before: item }] : [])).toReversed() }
      changed({ people: after, ...show(applyPatches(items, step.items)), undo: [...undo, step].slice(-MOST_STEPS), redo: [] })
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
    async retry() {
      await arranging // or what it saves could be read again beneath a change of the pages
      await flush()
    },

    dismiss: () => setState({ problem: undefined }),

    /** The added files that aren't stored yet. */
    unsavedFiles: (): readonly SourceRecord[] => newFiles,

    /** Saves what is left, and lets another tab edit. What can't be saved yet stays, for openEditor and saveLeft. */
    async close() {
      left.set(documentId, editor)
      setState({ selected: [] })
      await arranging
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

/** These values with one of them changed, or taken away (undefined). */
const withValue = (values: ReadonlyMap<string, string>, field: string, value: string | undefined) => {
  const next = new Map(values)
  if (value === undefined) next.delete(field)
  else next.set(field, value)
  return next
}

/** The last step, if it changed only items. */
const itemsStep = (undo: readonly Step[]) => {
  const last = undo.at(-1)
  return Array.isArray(last) ? last : undefined
}

// Near enough for a place that went through a turned page and back.
const same = (change: object, item: object) =>
  Object.entries(change).every(([key, value]) => {
    const was = (item as Record<string, unknown>)[key]
    return typeof value === 'number' && typeof was === 'number' ? Math.abs(value - was) < 1e-6 : Object.is(value, was)
  })
