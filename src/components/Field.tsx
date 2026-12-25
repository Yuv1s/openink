import { useId, type ComponentProps, type ReactNode } from 'react'
import { Input } from '@/components/ui/input'

interface FieldProps extends Omit<ComponentProps<'input'>, 'onChange'> {
  label: string
  hint?: string
  problem?: string
  onValue: (value: string) => void
}

/** A labelled input, with what is wrong with it below. */
export function Field({ label, hint, problem, onValue, ...input }: FieldProps) {
  const id = useId()
  return (
    <div className="grid min-w-0 content-start gap-1.5">
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      <Input
        {...input}
        id={id}
        onChange={(event) => onValue(event.target.value)}
        aria-invalid={problem ? true : undefined}
        aria-describedby={[hint && `${id}-hint`, problem && `${id}-problem`].filter(Boolean).join(' ') || undefined}
      />
      {hint && (
        <p id={`${id}-hint`} className="text-pretty text-muted-foreground">
          {hint}
        </p>
      )}
      {problem && (
        <p id={`${id}-problem`} className="text-pretty text-destructive">
          {problem}
        </p>
      )}
    </div>
  )
}

interface TickProps {
  label: string
  checked: boolean
  onChecked: (checked: boolean) => void
  /** What it does. */
  children: ReactNode
}

/** Something that is on or off. */
export function Tick({ label, checked, onChecked, children }: TickProps) {
  const id = useId()
  return (
    <div className="grid gap-1">
      <label className="flex items-center gap-2.5 font-medium pointer-coarse:min-h-11">
        <input
          type="checkbox"
          checked={checked}
          onChange={(event) => onChecked(event.target.checked)}
          aria-describedby={id}
          className="size-4 shrink-0 accent-primary outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        />
        {label}
      </label>
      <p id={id} className="text-pretty text-muted-foreground [overflow-wrap:anywhere] pointer-coarse:-mt-2.5">
        {children}
      </p>
    </div>
  )
}

interface ChoiceProps<Value extends string> {
  label: string
  value: Value
  options: [Value, string][]
  onChoose: (value: Value) => void
}

/** One of a few, in the device's own list. */
export function Choice<Value extends string>({ label, value, options, onChoose }: ChoiceProps<Value>) {
  const id = useId()
  return (
    <div className="grid min-w-0 gap-2">
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      <select
        id={id}
        value={value}
        onChange={(event) => onChoose(event.target.value as Value)}
        className="h-10 w-full min-w-0 rounded-md border border-input bg-background px-2 text-base outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:h-11 md:text-sm"
      >
        {options.map(([value, says]) => (
          <option key={value} value={value}>
            {says}
          </option>
        ))}
      </select>
    </div>
  )
}
