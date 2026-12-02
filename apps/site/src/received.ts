import './main.js';

/** Shows the reference number from the address (?ref=DT-...). Only a well-formed reference is shown. */
const ref = new URLSearchParams(window.location.search).get('ref') ?? '';
const el = document.getElementById('ref');
if (el) {
  if (/^DT-\d{6}-[A-Z2-9]{4}$/.test(ref)) el.textContent = ref;
  else el.hidden = true;
}

if (new URLSearchParams(window.location.search).get('logo') === 'failed') {
  document.getElementById('logo-note')?.removeAttribute('hidden');
}
