import { useSyncExternalStore } from 'react'
import { CommandPalette } from '@/components/CommandPalette'
import { UpdateNotice } from '@/components/UpdateNotice'
import { Doc } from '@/screens/Doc'
import { Help } from '@/screens/Help'
import { Home } from '@/screens/Home'
import { Link } from '@/screens/Link'
import { Settings } from '@/screens/Settings'
import { Verify } from '@/screens/Verify'

const onHashChange = (changed: () => void) => {
  window.addEventListener('hashchange', changed)
  return () => window.removeEventListener('hashchange', changed)
}

export default function App() {
  const hash = useSyncExternalStore(onHashChange, () => window.location.hash)
  const id = /^#\/doc\/([\w-]+)$/.exec(hash)?.[1]
  const sign = /^#\/sign(?:\/(.*))?$/.exec(hash)
  return (
    <>
      {id ? <Doc key={id} id={id} /> : sign ? <Link key={hash} code={sign[1] ?? ''} /> : hash === '#/verify' ? <Verify /> : hash === '#/help' ? <Help /> : /^#\/settings(\/(about|data))?$/.test(hash) ? <Settings at={hash.split('/')[2]} /> : <Home />}
      <CommandPalette />
      <UpdateNotice />
    </>
  )
}
