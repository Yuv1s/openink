import { useSyncExternalStore } from 'react'
import { CommandPalette } from '@/components/CommandPalette'
import { UpdateNotice } from '@/components/UpdateNotice'
import { Help } from '@/screens/Help'
import { Home } from '@/screens/Home'
import { Settings } from '@/screens/Settings'
import { Verify } from '@/screens/Verify'
import { Viewer } from '@/screens/Viewer'

const onHashChange = (changed: () => void) => {
  window.addEventListener('hashchange', changed)
  return () => window.removeEventListener('hashchange', changed)
}

export default function App() {
  const hash = useSyncExternalStore(onHashChange, () => window.location.hash)
  const id = /^#\/doc\/([\w-]+)$/.exec(hash)?.[1]
  return (
    <>
      {id ? <Viewer key={id} id={id} /> : hash === '#/verify' ? <Verify /> : hash === '#/help' ? <Help /> : /^#\/settings(\/(about|data))?$/.test(hash) ? <Settings at={hash.split('/')[2]} /> : <Home />}
      <CommandPalette />
      <UpdateNotice />
    </>
  )
}
