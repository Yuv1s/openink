import { useState } from 'react'
import { Field } from '@/components/Field'
import { FormDialog, FormShell, type FormDialogProps, type InDialog } from '@/components/FormDialog'
import type { Editor } from '@/lib/edit/editor'
import { MOST_NAME } from '@/lib/request/manifest'
import { copyDocument } from '@/lib/store'

interface TemplateProps {
  /** The document it is made from. */
  id: string
  editor: Editor
  title: string
  onDone: () => void
}

/** Keeps a document that was prepared for others to sign, with a role for each of them, to be used again. */
export function TemplateDialog({ open, onClose, onClosed, ...rest }: TemplateProps & FormDialogProps) {
  return <FormDialog {...{ open, onClose, onClosed }}>{(inside) => <Template {...rest} {...inside} />}</FormDialog>
}

function Template({ id, editor, title: called, onDone, ...inside }: TemplateProps & InDialog) {
  const [{ people, items, values }] = useState(() => editor.state.getState())
  const [title, setTitle] = useState(called)
  const [roles, setRoles] = useState<Record<string, string>>(() => Object.fromEntries(people.map(({ id, role = '' }) => [id, role])))
  const [wrong, setWrong] = useState<Record<string, string>>({})

  const run = async () => {
    const problems = {
      ...(!title.trim() && { title: 'Give it a name.' }),
      ...Object.fromEntries(people.filter(({ id }) => !roles[id].trim()).map(({ id }) => [id, 'Enter a role, like Client.'])),
    }
    setWrong(problems)
    if (Object.keys(problems).length) return undefined
    if (!editor.state.getState().saved) throw new Error('unsaved')
    await copyDocument(id, { title: title.trim(), template: true, people: people.map(({ id, ink }) => ({ id, ink, name: roles[id].trim(), email: '' })) }, editor.revision)
    return true
  }

  return (
    <FormShell
      title="Keep as a template"
      about="Use this document and its fields again with other people. The template stays on this device, without their names or emails."
      submit={['Keep template', 'Keeping…']}
      run={run}
      why={() => (editor.state.getState().saved ? undefined : "Your last changes aren't saved yet. Try again in a moment.")}
      onDone={onDone}
      {...inside}
    >
      <Field
        label="Template name"
        autoComplete="off"
        aria-required
        maxLength={MOST_NAME}
        value={title}
        problem={wrong.title}
        onValue={(title) => {
          setTitle(title)
          setWrong({ ...wrong, title: '' })
        }}
      />
      {people.map(({ id, name, role }) => (
        <Field
          key={id}
          label={`Role of ${name || role}`}
          placeholder="Client, landlord, witness…"
          autoComplete="off"
          aria-required
          maxLength={MOST_NAME}
          value={roles[id]}
          problem={wrong[id]}
          onValue={(role) => {
            setRoles({ ...roles, [id]: role })
            setWrong({ ...wrong, [id]: '' })
          }}
        />
      ))}
      {(items.some(({ type }) => type !== 'ask') || values.size > 0) && (
        <p className="text-pretty text-muted-foreground">What you filled in or added yourself is kept too, your signature included. Remove anything the next people shouldn't see.</p>
      )}
    </FormShell>
  )
}
