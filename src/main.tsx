import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import '@fontsource-variable/figtree/wght.css';
import './styles.css';
import { App } from './ui/App';
import { acceptInvite, boot } from './core/app';

registerSW({ immediate: true });
void boot();
window.addEventListener('hashchange', () => void acceptInvite());

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
