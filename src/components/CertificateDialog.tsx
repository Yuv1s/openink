import { useRef, useState, type FormEvent, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { importCertificate, problemWith, renewCertificate, whyNotCertificate } from '@/certificate'
import { Field } from '@/components/Field'
import { PickerFooter } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { CertificateError } from '@/lib/sign/problem'
import { StoreError, type CertificateRecord } from '@/lib/store'
import { explain } from '@/opening'

const LEAST = 8 // characters of a passphrase

interface CertificateDialogProps {
  open: boolean
  /** Reading one from a file, or making one here. */
  way: 'import' | 'make'
  /** The one it takes the place of. */
  was?: CertificateRecord
  person: { name: string; email: string }
  onDone: (certificate: CertificateRecord) => void
  onClose: () => void
  /** Once it has gone: puts the focus where the person carries on. */
  onClosed: () => void
}

/** Brings or makes the certificate that this device signs with. */
export function CertificateDialog({ open, onClose, onClosed, way, ...form }: CertificateDialogProps) {
  const busy = useRef(false) // what has begun can't be called off, so it isn't closed as if it were
  const close = () => busy.current || onClose()
  const Form = way === 'import' ? Import : Make
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        showCloseButton={false}
        className="max-h-dvh overflow-y-auto"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          onClosed()
        }}
      >
        <Form {...form} busy={busy} onCancel={close} />
      </DialogContent>
    </Dialog>
  )
}

interface FormProps extends Pick<CertificateDialogProps, 'was' | 'person' | 'onDone'> {
  busy: { current: boolean }
  onCancel: () => void
}

const REPLACES = "It takes the place of the one you have now, which can't be brought back. PDFs you already signed don't change."

function Import({ was, onDone, busy, onCancel }: FormProps) {
  const [wrong, setWrong] = useState<{ file?: string; password?: string; passphrase?: string }>({})
  const clear = () => setWrong({})
  const run = async (data: FormData) => {
    const [file, password, passphrase] = [data.get('file') as File, data.get('password') as string, data.get('passphrase') as string]
    const problems = {
      ...(!file.size && { file: file.name ? 'This file is empty.' : 'Choose a file.' }),
      ...([...passphrase].length < LEAST && { passphrase: `Use at least ${LEAST} characters.` }),
    }
    setWrong(problems)
    if (Object.keys(problems).length) return
    try {
      return await importCertificate(file, password, passphrase, was?.fingerprint)
    } catch (error) {
      if (!(error instanceof CertificateError)) throw error
      setWrong({ [error.reason === 'wrong-password' ? 'password' : 'file']: whyNotCertificate(error) })
    }
  }
  return (
    <Shell
      {...{ busy, onCancel, onDone, run }}
      title="Import a certificate"
      about={`Use a certificate that someone issued to you, from a .p12 or .pfx file. OpenInk reads it on this device.${was ? ` ${REPLACES}` : ''}`}
      submit={['Import', 'Importing…']}
    >
      <Field label="Certificate file" name="file" type="file" className="py-[7px] file:mr-3 pointer-coarse:py-[9px]" accept=".p12,.pfx,application/x-pkcs12" problem={wrong.file} onValue={clear} />
      <Field label="Password of the file" name="password" type="password" autoComplete="off" problem={wrong.password} onValue={clear} />
      <Field
        label="New passphrase"
        name="passphrase"
        type="password"
        autoComplete="off"
        hint="It protects the certificate on this device. OpenInk asks for it when you finish a document, once each time you open the app."
        problem={wrong.passphrase}
        onValue={clear}
      />
    </Shell>
  )
}

function Make({ was, person, onDone, busy, onCancel }: FormProps) {
  const [wrong, setWrong] = useState<ReturnType<typeof problemWith>>({})
  const clear = () => setWrong({})
  const run = async (data: FormData) => {
    const [name, email] = ['name', 'email'].map((field) => (data.get(field) as string).trim())
    const problems = problemWith({ name, email })
    setWrong(problems)
    if (!Object.keys(problems).length) return renewCertificate({ name, email }, was?.fingerprint)
  }
  return (
    <Shell
      {...{ busy, onCancel, onDone, run }}
      title={was ? 'Make a new certificate' : 'Make a certificate'}
      about={`People who open your signed PDFs can see this name and email.${was ? ` ${REPLACES}` : ''}`}
      submit={['Make certificate', 'Making it…']}
    >
      <Field label="Full name" name="name" autoComplete="name" defaultValue={person.name} problem={wrong.name} onValue={clear} />
      <Field label="Email" name="email" type="email" autoComplete="email" defaultValue={person.email} problem={wrong.email} onValue={clear} />
    </Shell>
  )
}

interface ShellProps extends Pick<FormProps, 'busy' | 'onCancel' | 'onDone'> {
  title: string
  about: string
  submit: [says: string, meanwhile: string]
  /** Gives nothing when something in a field is wrong, and has said so there. */
  run: (data: FormData) => Promise<CertificateRecord | undefined>
  children: ReactNode
}

function Shell({ title, about, submit, run, busy, onCancel, onDone, children }: ShellProps) {
  const [working, setWorking] = useState(false)
  const [failure, setFailure] = useState('')
  const submitted = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy.current) return
    const form = event.currentTarget
    const data = new FormData(form) // read before the fields are off, when it would be empty
    const set = (now: boolean) => flushSync(() => setWorking((busy.current = now)))
    set(true)
    setFailure('')
    let made: CertificateRecord | undefined
    try {
      made = await run(data)
    } catch (error) {
      setFailure(error instanceof StoreError && error.reason === 'changed' ? 'Your certificate changed in another tab. Close this and look at it again.' : explain(error))
    }
    set(false)
    if (made) onDone(made)
    else form.querySelector<HTMLElement>('[aria-invalid]')?.focus()
  }
  return (
    <form onSubmit={(event) => void submitted(event)} noValidate className="grid gap-5">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="text-pretty">{about}</DialogDescription>
      </DialogHeader>
      <fieldset disabled={working} className="grid min-w-0 gap-4">
        {children}
      </fieldset>
      {failure && (
        <p role="alert" className="text-pretty text-destructive">
          {failure}
        </p>
      )}
      <PickerFooter>
        <Button type="button" variant="outline" aria-disabled={working} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" aria-disabled={working}>
          {submit[working ? 1 : 0]}
        </Button>
      </PickerFooter>
    </form>
  )
}
