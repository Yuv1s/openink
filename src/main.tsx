import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { hasLinks } from './lib/link/courier.ts'
import { sendWaiting, stopLinks, whenInFront } from './links.ts'
import { startOffline } from './updates.ts'

// A meta CSP can't set frame-ancestors (D13), so refuse to run inside a frame.
if (window.top === window.self) {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
  void startOffline()
  if (hasLinks) {
    stopLinks().catch(() => {}) // those that couldn't be stopped yet
    whenInFront(() => void sendWaiting().catch(() => {}))
  }
}
