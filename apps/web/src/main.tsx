import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { applyBrandTokens } from './brand/apply.js';
import { hostProblem } from './demo/host-guard.js';
import { runPendingDemoReset } from './demo/reset.js';
import { isTauriRuntime } from './pwa.js';
import { initAppearance } from './ui/appearance.js';
import './index.css';

applyBrandTokens(__DAWA_BRAND__);
// Theme and "Reduce effects" are set on <html> before the first render, so there is no flash.
initAppearance();
if (__DAWA_TEST_MODE__) document.documentElement.setAttribute('data-test-build', '');

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root element #root not found');
}

/**
 * Start-up. First the host guard (a demo build never runs on the real addresses, a real build never
 * on the demo address). Then, in the demo, a "Reset demo" the visitor asked for is carried out BEFORE
 * anything opens the database. Only then does the app start.
 */
const blocked = hostProblem(__DAWA_DEMO__, window.location.hostname, isTauriRuntime());
if (blocked) {
  createRoot(rootEl).render(
    <main
      style={{
        maxWidth: '36rem',
        margin: '4rem auto',
        padding: '0 16px',
        fontFamily: 'sans-serif',
      }}
    >
      <h1>This page cannot run here</h1>
      <p data-testid="host-blocked">{blocked}</p>
    </main>,
  );
} else {
  const start = () =>
    createRoot(rootEl).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  if (__DAWA_DEMO__) {
    // A failed reset must not leave the demo blank: start anyway (the note stays for next time).
    runPendingDemoReset().then(start, start);
  } else {
    start();
  }
}
