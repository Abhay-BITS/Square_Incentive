import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// Tell the Beats CRM the page has started. If vibe.ready() is never called, the CRM
// shows a "didn't start" card after 15 seconds. Outside the CRM (local development)
// the SDK is not loaded, so this does nothing.
try {
  window.vibe?.onReady(() => {
    // A timeout, not requestAnimationFrame: animation frames never fire while the
    // iframe is hidden, and the CRM may keep it hidden until ready() is called.
    setTimeout(() => window.vibe?.ready(), 0)
  })
} catch {
  // SDK missing or failed: the app still works on its own.
}
