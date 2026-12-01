import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { applyBrandTokens } from './brand/apply.js';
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

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
