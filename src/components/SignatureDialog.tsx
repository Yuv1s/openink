import { useId, useRef, useState, type ReactNode } from 'react'
import { DrawSignature } from '@/components/DrawSignature'
import { AskField } from '@/components/FieldDialog'
import { SavedSignatures } from '@/components/SavedSignatures'
import { TypeSignature } from '@/components/TypeSignature'
import { UploadSignature } from '@/components/UploadSignature'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import type { SignatureKind } from '@/lib/edit/items'
import { INKS } from '@/lib/ink'
import { addSignature, MOST_SAVED, StoreError, type NewSignature, type SignatureRecord } from '@/lib/store'
import { explain } from '@/opening'

/** What the picker opens with. */
export interface Picking {
  /** One for each time it opens, so nothing of the last time is left. */
  id: string
  kind: SignatureKind
  /** Undefined when they couldn't be read. */
  saved?: SignatureRecord[]
  name: string
  /** The person was never asked for their name. */
  askName: boolean
  /** It can be left out, and what comes after it still asked for. */
  skips?: boolean
  /** One is made to be kept, not to be placed now. */
  keeps?: boolean
  /** What the person said they are, where they aren't the first letters of the name. */
  initials?: string
  ink?: string
}

interface PickerProps {
  picking: Picking
  /** It was closed, so what is still being made is neither kept nor placed. */
  isOver: () => boolean
  /** They said their name, or '' to skip it. */
  onName: (name: string) => void
  onCancel: () => void
  onSkip: () => void
  onUse: (signature: NewSignature) => void
}

interface SignatureDialogProps extends Omit<PickerProps, 'picking' | 'isOver'> {
  open: boolean
  picking?: Picking
  /** Once it has gone: puts the focus where the person carries on. */
  onClosed: () => void
}

/** Where a signature or initials are made and chosen (S3): a sheet from the bottom on a phone. */
export function SignatureDialog({ open, picking, onName, onCancel, onSkip, onUse, onClosed }: SignatureDialogProps) {
  const over = useRef(new Set<string>()) // noted at once, not when React next renders: something may be finished in between
  const cancel = () => {
    if (picking) over.current.add(picking.id)
    onCancel()
  }
  const skip = () => {
    if (picking) over.current.add(picking.id)
    onSkip()
  }
  const use = (signature: NewSignature) => {
    if (picking) over.current.add(picking.id)
    onUse(signature)
  }
  return (
    <Dialog open={open} onOpenChange={cancel}>
      <DialogContent
        showCloseButton={false}
        className="max-h-dvh overflow-y-auto max-sm:top-auto max-sm:bottom-0 max-sm:max-w-full max-sm:translate-y-0 max-sm:rounded-b-none sm:max-w-xl short:max-w-full short:gap-2 short:p-3 max-sm:data-closed:zoom-out-100 max-sm:data-closed:slide-out-to-bottom max-sm:data-open:zoom-in-100 max-sm:data-open:slide-in-from-bottom"
        onInteractOutside={(event) => event.preventDefault()} // a stroke that slips off the pad must not lose the drawing
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          onClosed()
        }}
      >
        {picking && (
          <Picker
            key={picking.id}
            {...{ picking, onName }}
            isOver={() => over.current.has(picking.id)}
            onCancel={cancel}
            onSkip={skip}
            onUse={use}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function Picker({ picking, isOver, onName, onCancel, onSkip, onUse }: PickerProps) {
  const { kind } = picking
  const leave = picking.skips ? { says: 'Skip', go: onSkip } : { says: 'Cancel', go: onCancel }
  const [saved, setSaved] = useState(picking.saved)
  const [name, setName] = useState(picking.name)
  const [step, setStep] = useState<'name' | 'saved' | 'new'>(picking.askName ? 'name' : picking.keeps ? 'new' : 'saved')
  const [ink, setInk] = useState(picking.ink ?? INKS[0].color)
  const [wanted, setWanted] = useState(true)
  const busy = useRef(false) // one at a time, whichever tab it is from: a second click would save it twice

  if (step === 'name') {
    const answer = (name: string) => {
      setName(name)
      setStep('new')
      onName(name)
    }
    return (
      <AskField
        field="name"
        why="OpenInk uses it to write your signature and initials, and shows it under your signature. It's saved only on this device."
        onAnswer={answer}
      >
        <Button type="button" variant="outline" onClick={() => answer('')}>
          Skip
        </Button>
      </AskField>
    )
  }
  if (step === 'saved' && saved?.length) {
    return <SavedSignatures {...{ kind, saved, onUse, leave }} onChanged={setSaved} onNew={() => setStep('new')} />
  }

  const noun = kind === 'initials' ? 'sets of initials' : 'signatures'
  const unable = !saved
    ? `OpenInk couldn't read your saved ${noun}, so this can't be added to them. You can still use it here.`
    : saved.length >= MOST_SAVED && `You have ${MOST_SAVED} saved ${noun}, the most OpenInk keeps. You can still use this one here.`
  const finish = async (make: () => Promise<NewSignature>) => {
    if (busy.current || isOver()) return
    busy.current = true
    try {
      const signature = await make()
      if (isOver()) return
      if (wanted && !unable) await addSignature(signature)
      if (!isOver()) onUse(signature)
    } finally {
      busy.current = false
    }
  }
  const maker = { kind, ink, onInk: setInk, finish: { kind, unable, wanted, keeps: picking.keeps, onWanted: setWanted, leave, onFinish: finish } }
  return (
    <Tabs defaultValue="draw" className="min-w-0 short:gap-2">
      <div className="grid gap-4 short:grid-cols-[1fr_auto] short:items-center">
        <DialogHeader>
          <DialogTitle>{kind === 'initials' ? 'Add your initials' : 'Add your signature'}</DialogTitle>
          <DialogDescription className="text-pretty short:sr-only">
            Draw it, type it, or use a photo of it. It's saved only on this device.
          </DialogDescription>
        </DialogHeader>
        <TabsList>
          <TabsTrigger value="draw">Draw</TabsTrigger>
          <TabsTrigger value="type">Type</TabsTrigger>
          <TabsTrigger value="upload">Upload</TabsTrigger>
        </TabsList>
      </div>
      {/* Every tab stays, so looking at another doesn't lose a drawing. */}
      <TabsContent value="draw" forceMount tabIndex={-1}>
        <DrawSignature {...maker} />
      </TabsContent>
      <TabsContent value="type" forceMount tabIndex={-1}>
        <TypeSignature {...maker} name={name} initials={picking.initials} />
      </TabsContent>
      <TabsContent value="upload" forceMount tabIndex={-1}>
        <UploadSignature {...maker} />
      </TabsContent>
    </Tabs>
  )
}

/** The dialog's last row. On a phone the buttons share it, as a sheet has little height to spare. */
export function PickerFooter({ children }: { children: ReactNode }) {
  return (
    <DialogFooter className="flex-row flex-wrap items-center justify-end max-sm:rounded-b-none max-sm:*:data-[slot=button]:flex-1 short:-mx-3 short:-mb-3 short:px-3 short:py-2">
      {children}
    </DialogFooter>
  )
}

/** The button that uses nothing. */
export interface Leave {
  says: string
  go: () => void
}

interface FinishProps {
  kind: SignatureKind
  /** Why it can't be saved. */
  unable: string | false
  /** It is only kept, so there is nothing to choose. */
  keeps?: boolean
  wanted: boolean
  onWanted: (wanted: boolean) => void
  leave: Leave
  /** Keeps what is made, if that is wanted, and goes on to place it. */
  onFinish: (make: () => Promise<NewSignature>) => Promise<void>
}

/** What drawing, typing and uploading are each given. */
export interface MakerProps {
  kind: SignatureKind
  ink: string
  onInk: (color: string) => void
  finish: FinishProps
}

/** Whether to keep what was made, and using it. `make` is there once there is something to use. */
export function Finish({ make, kind, unable, keeps, wanted, onWanted, leave, onFinish }: FinishProps & { make?: () => Promise<NewSignature> }) {
  const [problem, setProblem] = useState<string>()

  const finish = async () => {
    if (!make) return
    try {
      await onFinish(make)
    } catch (error) {
      const unsaved = error instanceof StoreError && !keeps ? ' Or untick the box below to use it here without saving it.' : ''
      setProblem(explain(error) + unsaved)
    }
  }

  return (
    <div className="grid gap-4 short:gap-2">
      {unable && <p className="text-pretty text-muted-foreground">{unable}</p>}
      {problem && (
        <p role="alert" className="text-pretty text-destructive">
          {problem}
        </p>
      )}
      <PickerFooter>
        {!unable && !keeps && (
          <label className="mr-auto flex items-center gap-2.5 max-sm:w-full pointer-coarse:min-h-11 short:w-auto">
            <input
              type="checkbox"
              checked={wanted}
              onChange={(event) => onWanted(event.target.checked)}
              className="size-4 accent-primary outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
            />
            Save to my {kind === 'initials' ? 'initials' : 'signatures'}
          </label>
        )}
        <Button variant="outline" onClick={leave.go}>
          {leave.says}
        </Button>
        <Button aria-disabled={!make} onClick={finish}>
          {keeps ? 'Save' : 'Use'} {kind}
        </Button>
      </PickerFooter>
    </div>
  )
}

interface InkRowProps extends Pick<MakerProps, 'ink' | 'onInk'> {
  /** Black or blue, unless it is something else's colour. */
  colors?: readonly { name: string; color: string }[]
  children?: ReactNode
}

/** The colours to choose from, in the row below what is being made. */
export function InkRow({ ink, onInk, colors = INKS, children }: InkRowProps) {
  const group = useId()
  return (
    <div className="flex items-center justify-between gap-1">
      <fieldset className="flex">
        <legend className="sr-only">{colors === INKS ? 'Ink' : 'Color'}</legend>
        {colors.map(({ name, color }) => (
          <label key={color} title={name} className="relative grid size-9 cursor-pointer place-items-center pointer-coarse:size-11">
            <input
              type="radio"
              name={group}
              aria-label={name}
              checked={ink === color}
              onChange={() => onInk(color)}
              className="peer sr-only"
            />
            <span
              aria-hidden
              style={{ background: color }}
              className="size-5 rounded-full ring-1 ring-foreground/25 ring-offset-2 ring-offset-popover transition-shadow dark:ring-offset-white duration-150 ease-out peer-checked:ring-2 peer-checked:ring-primary peer-focus-visible:ring-4 peer-focus-visible:ring-ring/60"
            />
          </label>
        ))}
      </fieldset>
      <div className="flex gap-1">{children}</div>
    </div>
  )
}
