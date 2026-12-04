import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.tsx'
import './index.css'
import { installArcheliaAuthFetch } from './utils/authFetch'

// P0-09: allega automaticamente il JWT alle chiamate verso l'api-gateway (moduli admin ora protetti da requireAdmin)
installArcheliaAuthFetch();

console.log('UI Server deployed: Version 2 - Desktop OS Fix');

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
