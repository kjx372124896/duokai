import './assets/main.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import LoginGate from './LoginGate'
import UpdatePanel from './UpdatePanel'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <LoginGate />
    <UpdatePanel />
  </StrictMode>
)
