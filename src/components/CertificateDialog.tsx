import { useState } from 'react'
import { restoreCertificate, whyNotBackup } from '@/backup'
import { importCertificate, problemWith, problemWithNew, renewCertificate, whyNotCertificate } from '@/certificate'
import { Field } from '@/components/Field'
import { FormDialog, FormShell, type FormDialogProps, type InDialog } from '@/components/FormDialog'
import { BackupError, backupKind } from '@/lib/backup/file'
import { CertificateError } from '@/lib/sign/problem'
import { StoreError, type CertificateRecord } from '@/lib/store'

interface CertificateDialogProps extends FormDialogProps {
  /** Reading one from a file, or making one here. */
  way: 'import' | 'make'
  /** The one it takes the place of. */
  was?: CertificateRecord
  person: { name: string; email: string }
  onDone: (certificate: CertificateRecord) => void
}

/** Brings or makes the certificate that this device signs with. */
export function CertificateDialog({ open, onClose, onClosed, way, ...form }: CertificateDialogProps) {
  const Form = way === 'import' ? Import : Make
  return <FormDialog {...{ open, onClose, onClosed }}>{(inside) => <Form {...form} {...inside} />}</FormDialog>
}

type FormProps = Pick<CertificateDialogProps, 'was' | 'person' | 'onDone'> & InDialog

const whyNot = (error: unknown) =>
  error instanceof StoreError && error.reason === 'changed' ? 'Your certificate changed in another tab. Close this and look at it again.' : undefined

const REPLACES = "It takes the place of the one you have now, which can't be brought back. PDFs you already signed don't change."

function Import({ was, onDone, busy, onCancel }: FormProps) {
  const [isBackup, setIsBackup] = useState(false) // of OpenInk's own, which has only the one passphrase
  const [wrong, setWrong] = useState<{ file?: string; password?: string; passphrase?: string }>({})
  const clear = () => setWrong({})
  const run = async (data: FormData) => {
    const [file, password, passphrase] = [data.get('file') as File, data.get('password') as string, data.get('passphrase') as string | null]
    const problems = {
      ...(!file.size && { file: file.name ? 'This file is empty.' : 'Choose a file.' }),
      ...(passphrase !== null && problemWithNew(passphrase)),
    }
    setWrong(problems)
    if (Object.keys(problems).length) return
    try {
      return await (passphrase === null ? restoreCertificate(file, password, was) : importCertificate(file, password, passphrase, was))
    } catch (error) {
      if (error instanceof BackupError) return setWrong({ [error.reason === 'wrong-passphrase' ? 'password' : 'file']: whyNotBackup(error) }) as undefined
      if (!(error instanceof CertificateError)) throw error
      setWrong({ [error.reason === 'wrong-password' ? 'password' : 'file']: whyNotCertificate(error) })
    }
  }
  const chosen = async (file?: File) => {
    clear()
    try {
      const kind = file && (await backupKind(file))
      setIsBackup(kind === 'certificate')
      if (kind === 'everything') setWrong({ file: 'This is a backup of everything. Close this, then choose Restore a backup under Data.' })
    } catch (error) {
      setIsBackup(false)
      if (error instanceof BackupError) setWrong({ file: whyNotBackup(error) })
    }
  }
  return (
    <FormShell
      {...{ busy, onCancel, onDone, run }}
      why={whyNot}
      title="Import a certificate"
      about={`Use a certificate that someone issued to you, from a .p12 or .pfx file, or a backup of your certificate from OpenInk. OpenInk reads it on this device. Acrobat shows a verified name only if the certificate chains to an authority that Acrobat trusts.${was ? ` ${REPLACES}` : ''}`}
      submit={['Import', 'Importing…']}
    >
      <Field label="Certificate file" name="file" type="file" className="py-[7px] file:mr-3 pointer-coarse:py-[9px]" accept=".p12,.pfx,.openink,application/x-pkcs12" problem={wrong.file} onInput={(event) => void chosen(event.currentTarget.files?.[0])} onValue={() => {}} />
      <Field label={isBackup ? 'Backup passphrase' : 'File password'} name="password" type="password" autoComplete="off" problem={wrong.password} onValue={clear} />
      {!isBackup && (<Field
        label="New passphrase"
        name="passphrase"
        type="password"
        autoComplete="off"
        hint="It protects the certificate on this device. OpenInk asks for it when you finish a document, once each time you open the app."
        problem={wrong.passphrase}
        onValue={clear}
      />)}
    </FormShell>
  )
}

function Make({ was, person, onDone, busy, onCancel }: FormProps) {
  const [wrong, setWrong] = useState<ReturnType<typeof problemWith>>({})
  const clear = () => setWrong({})
  const run = async (data: FormData) => {
    const [name, email] = ['name', 'email'].map((field) => (data.get(field) as string).trim())
    const problems = problemWith({ name, email })
    setWrong(problems)
    if (!Object.keys(problems).length) return renewCertificate({ name, email }, was)
  }
  return (
    <FormShell
      {...{ busy, onCancel, onDone, run }}
      why={whyNot}
      title={was ? 'Make a new certificate' : 'Make a certificate'}
      about={`People who open your signed PDFs can see this name and email.${was ? ` ${REPLACES}` : ''}`}
      submit={['Make certificate', 'Making it…']}
    >
      <Field label="Full name" name="name" autoComplete="name" defaultValue={person.name} problem={wrong.name} onValue={clear} />
      <Field label="Email" name="email" type="email" autoComplete="email" defaultValue={person.email} problem={wrong.email} onValue={clear} />
    </FormShell>
  )
}
