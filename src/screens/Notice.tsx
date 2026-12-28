import type { ReactNode } from 'react'
import { Info } from 'lucide-react'
import { Button } from '@/components/ui/button'

interface NoticeProps {
  children: ReactNode
  action?: string
  onAction?: () => void
}

export function Notice({ children, action, onAction }: NoticeProps) {
  return (
    <div className="flex items-start gap-2 border-b bg-primary/5 px-4 py-2.5 text-sm dark:bg-primary/10">
      <Info className="size-5 shrink-0 text-primary" strokeWidth={1.5} aria-hidden />
      <p className="text-pretty">{children}</p>
      {action && (
        <Button variant="ghost" className="-my-2 ml-auto" onClick={onAction}>
          {action}
        </Button>
      )}
    </div>
  )
}
