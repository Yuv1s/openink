import { useSyncExternalStore } from 'react'
import { UpdateNotice } from '@/components/UpdateNotice'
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
      {id ? <Viewer key={id} id={id} /> : hash === '#/verify' ? <Verify /> : /^#\/settings(\/about)?$/.test(hash) ? <Settings about={hash.endsWith('/about')} /> : <Home />}
      <UpdateNotice />
    </>
  )
}
