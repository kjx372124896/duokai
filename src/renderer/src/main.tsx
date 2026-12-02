import './assets/main.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import LoginGate from './LoginGate'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <LoginGate />
  </StrictMode>
)
