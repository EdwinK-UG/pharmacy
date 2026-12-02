import './main.js';
import { formatDate, formatSize, manifestFailureAction, parseManifest } from './shared/release.js';

/**
 * Shows the version, size, date and SHA-256 of the published installer, read from latest.json in the
 * visitor's browser. If it cannot be read (offline, bucket not set up, CORS missing, bad file) the
 * Download button is hidden, so a visitor is never given a dead link, and the page says the installer
 * is not available just now and points to "contact us". Without JavaScript the button simply stays.
 */
const box = document.getElementById('release');
const manifestUrl = box?.dataset['manifest'];
if (box && manifestUrl) {
  const fallback = document.getElementById('release-fallback');
  const set = (id: string, text: string) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  fetch(manifestUrl, { signal: controller.signal, cache: 'no-cache', credentials: 'omit' })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
    .then((json: unknown) => {
      const m = parseManifest(json);
      if (!m) throw new Error('bad manifest');
      set('rel-version', m.version);
      set('rel-size', formatSize(m.size));
      set('rel-date', formatDate(m.builtAt));
      set('rel-sha', m.sha256);
      box.hidden = false;
    })
    .catch((error: unknown) => {
      if (manifestFailureAction(error) === 'hide-button') {
        const button = document.getElementById('download-btn');
        if (button) button.hidden = true;
      }
      if (fallback) fallback.hidden = false;
    })
    .finally(() => clearTimeout(timer));
}
