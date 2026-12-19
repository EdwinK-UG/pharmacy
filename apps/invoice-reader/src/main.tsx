import { configureCloudReader } from '@dawa/reader-kit';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import { App } from './App.js';
import { setUpdateWaiting, UpdateReadyBar } from './update-ready.js';
import './index.css';

// Pass this app's Vite build flags into @dawa/reader-kit so staging/test builds talk to
// reader-staging.dawatill.app and never the live reader.
configureCloudReader({
  testMode: __DAWA_TEST_MODE__,
  configuredUrl: (import.meta.env as Record<string, string | undefined>)['VITE_CLOUD_READER_URL'],
});

if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  // Offer a newer version as soon as the browser has it ready (see update-ready.tsx).
  const updateSW = registerSW({
    immediate: false,
    onNeedRefresh() {
      setUpdateWaiting(updateSW);
    },
  });
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
      <UpdateReadyBar />
    </StrictMode>,
  );
}
