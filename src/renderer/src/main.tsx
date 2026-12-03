import './assets/main.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import LoginGate from './LoginGate'
import UpdatesProvider from './UpdatesProvider'
import UpdateNotification from './UpdateNotification'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <UpdatesProvider>
      <LoginGate />
      <UpdateNotification />
    </UpdatesProvider>
  </StrictMode>
)
