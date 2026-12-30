import { useState } from 'react'
import { backUpCertificate, backUpEverything, checkBackup, whyNotBackup, type Checked } from '@/backup'
import { day, problemWithNew } from '@/certificate'
import { Field } from '@/components/Field'
import { FormDialog, FormShell, type FormDialogProps, type InDialog } from '@/components/FormDialog'
import { today } from '@/lib/edit/text'
import { download } from '@/lib/download'
import { BackupError } from '@/lib/backup/file'
import { hasLinks } from '@/lib/link/courier'
import type { CertificateRecord } from '@/lib/store'

/** Why a backup can't be made, which isn't about a file someone chose. */
function whyNotMade(error: unknown) {
  if (!(error instanceof BackupError)) return undefined
  return error.reason === 'too-large' ? whyNotBackup(error) : "Something OpenInk keeps on this device is damaged, so it can't make a full backup. Download the documents you need instead."
}

interface BackUpDialogProps extends FormDialogProps {
  /** Only this, and not everything. */
  certificate?: CertificateRecord
  onDone: () => void
}

/** Makes a backup and hands it to the browser to save. */
export function BackUpDialog({ certificate, onDone, ...dialog }: BackUpDialogProps) {
  return <FormDialog {...dialog}>{(inside) => (certificate?.kind === 'imported' ? <Brought {...{ certificate, onDone, ...inside }} /> : <BackUp {...{ certificate, onDone, ...inside }} />)}</FormDialog>
}

function BackUp({ certificate, ...inside }: Pick<BackUpDialogProps, 'certificate' | 'onDone'> & InDialog) {
  const [wrong, setWrong] = useState<ReturnType<typeof problemWithNew>>({})
  const clear = () => setWrong({})
  const run = async (data: FormData) => {
    const passphrase = data.get('passphrase') as string
    const problems = problemWithNew(passphrase, data.get('again') as string)
    setWrong(problems)
    if (Object.keys(problems).length) return
    const file = certificate ? await backUpCertificate(certificate, passphrase) : await backUpEverything(passphrase)
    if (file) download(file, `OpenInk ${certificate ? 'certificate' : 'backup'} ${today()}.openink`)
    return true
  }
  return (
    <FormShell
      {...inside}
      {...{ run }}
      why={whyNotMade}
      title={certificate ? 'Back up your certificate' : 'Back up everything'}
      about={
        certificate
          ? 'You get one file with your certificate and its key. Anyone who has the file and its passphrase can sign as you.'
          : `You get one file with your documents, signed copies, signatures, profile and certificate. Only its passphrase opens it. A certificate you imported still needs its own passphrase to sign.${hasLinks ? " The links you sent for signing aren't in it." : ''}`
      }
      submit={['Back up', 'Backing up…']}
    >
      <Field
        label="New passphrase"
        name="passphrase"
        type="password"
        autoComplete="new-password"
        hint="You need it to restore the backup. OpenInk can't recover it, so keep it somewhere safe."
        problem={wrong.passphrase}
        onValue={clear}
      />
      <Field label="Repeat the passphrase" name="again" type="password" autoComplete="new-password" problem={wrong.again} onValue={clear} />
    </FormShell>
  )
}

/** A certificate that was brought has a passphrase already. */
function Brought({ certificate, ...inside }: { certificate: CertificateRecord; onDone: () => void } & InDialog) {
  const [wrong, setWrong] = useState('')
  const run = async (data: FormData) => {
    const file = await backUpCertificate(certificate, data.get('passphrase') as string)
    if (!file) return setWrong('Wrong passphrase.') as undefined
    download(file, `OpenInk certificate ${today()}.openink`)
    return true
  }
  return (
    <FormShell
      {...inside}
      {...{ run }}
      title="Back up your certificate"
      about="You get one file with your certificate and its key. The passphrase you use to sign opens it too."
      submit={['Back up', 'Backing up…']}
    >
      <Field label="Certificate passphrase" name="passphrase" type="password" autoComplete="off" problem={wrong} onValue={() => setWrong('')} />
    </FormShell>
  )
}

interface RestoreDialogProps extends FormDialogProps {
  /** How many documents are here now. */
  documents: number
  onDone: () => void
}

const count = (documents: number) => (documents === 1 ? '1 document' : `${documents || 'no'} documents`)

/** Opens a backup and checks all of it, and only then asks whether it may take the place of what is here. */
export function RestoreDialog({ documents, onDone, ...dialog }: RestoreDialogProps) {
  const [checked, setChecked] = useState<Checked>()
  const closed = () => {
    setChecked(undefined)
    dialog.onClosed()
  }
  return (
    <FormDialog {...dialog} onClosed={closed}>
      {(inside) =>
        checked ? (
          <FormShell
            key="sure"
            {...inside}
            run={async () => {
              await checked.restore()
              return true
            }}
            {...{ onDone }}
            destructive
            title="Replace everything on this device?"
            about={`This backup is from ${day(checked.madeAt)} and has ${count(checked.documents)}. It takes the place of everything OpenInk keeps here now: ${count(documents)}, your signatures, profile and certificate. You can't undo this.`}
            submit={['Replace everything', 'Restoring…']}
          />
        ) : (
          <Open key="open" {...inside} onDone={setChecked} />
        )
      }
    </FormDialog>
  )
}

function Open({ onDone, ...inside }: { onDone: (checked: Checked) => void } & InDialog) {
  const [wrong, setWrong] = useState<{ file?: string; passphrase?: string }>({})
  const clear = () => setWrong({})
  const run = async (data: FormData) => {
    const file = data.get('file') as File
    if (!file.size) return setWrong({ file: file.name ? 'This file is empty.' : 'Choose a file.' }) as undefined
    try {
      return await checkBackup(file, data.get('passphrase') as string)
    } catch (error) {
      if (!(error instanceof BackupError)) throw error
      setWrong({ [error.reason === 'wrong-passphrase' ? 'passphrase' : 'file']: whyNotBackup(error) })
    }
  }
  return (
    <FormShell
      {...inside}
      {...{ run, onDone }}
      title="Restore a backup"
      about="OpenInk checks the whole file first. Nothing on this device changes until you say so. Restore only a backup you made yourself."
      submit={['Check backup', 'Checking…']}
    >
      <Field label="Backup file" name="file" type="file" className="py-[7px] file:mr-3 pointer-coarse:py-[9px]" problem={wrong.file} onValue={clear} />
      <Field label="Backup passphrase" name="passphrase" type="password" autoComplete="off" problem={wrong.passphrase} onValue={clear} />
    </FormShell>
  )
}
