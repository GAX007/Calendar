import {StrictMode, Suspense, lazy} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

// /visor: the 3D exercise viewer alone (the iOS app embeds it); everything else is the app
const VisorPagina = lazy(() => import('./visor/VisorPagina'));
const soloVisor = window.location.pathname.replace(/\/+$/, '') === '/visor';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {soloVisor ? <Suspense fallback={<div className="fixed inset-0 bg-[#0B1220]" />}><VisorPagina /></Suspense> : <App />}
  </StrictMode>,
);
