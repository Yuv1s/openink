import { Minus, Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { useZoom } from '@/screens/viewing'

export function ZoomButtons({ zoom: { percent, zoomIn, zoomOut, fit } }: { zoom: ReturnType<typeof useZoom> }) {
  return (
    <div role="group" aria-label="Zoom" className="ml-auto flex items-center">
      <Button variant="ghost" size="icon" aria-label="Zoom out" title="Zoom out" onClick={zoomOut}>
        <Minus className="size-5" strokeWidth={1.5} />
      </Button>
      <Button variant="ghost" className="w-16 px-0 tabular-nums" aria-label={`${Math.round(percent)}%, fit the width`} title="Fit the width" onClick={fit}>
        {Math.round(percent)}%
      </Button>
      <Button variant="ghost" size="icon" aria-label="Zoom in" title="Zoom in" onClick={zoomIn}>
        <Plus className="size-5" strokeWidth={1.5} />
      </Button>
    </div>
  )
}
