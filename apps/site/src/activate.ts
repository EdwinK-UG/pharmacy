import './main.js';
import {
  checkLogoMeta,
  cleanRequestCode,
  codeFromHash,
  validateActivationForm,
  whatsappMessage,
  type FieldName,
} from './shared/activation-form.js';

const form = document.getElementById('request-form') as HTMLFormElement | null;
if (form) init(form);

function init(form: HTMLFormElement) {
  const formArea = document.getElementById('form-area') as HTMLElement;
  const confirm = document.getElementById('confirm') as HTMLElement;
  const confirmRef = document.getElementById('confirm-ref') as HTMLElement;
  const errorBox = document.getElementById('form-error') as HTMLElement;
  const submit = document.getElementById('submit-btn') as HTMLButtonElement;
  const wa = document.getElementById('wa-btn') as HTMLAnchorElement | null;
  const logoInput = form.elements.namedItem('logo') as HTMLInputElement | null;
  const codeField = form.elements.namedItem('requestCode') as HTMLTextAreaElement;

  // The app opens this page as /activate/#code=DAWA-REQ-...
  const fromApp = codeFromHash(window.location.hash);
  if (fromApp) {
    codeField.value = fromApp;
    // The code stays out of the address bar and the browser history once it is in the form.
    history.replaceState(null, '', window.location.pathname);
  }

  const values = (): Record<string, unknown> => {
    const data = new FormData(form);
    const out: Record<string, unknown> = {};
    data.forEach((v, k) => {
      out[k] = typeof v === 'string' ? v : '';
    });
    out['consent'] = (form.elements.namedItem('consent') as HTMLInputElement).checked;
    return out;
  };

  const showErrors = (errors: Partial<Record<FieldName, string>>) => {
    form.querySelectorAll<HTMLElement>('[data-field]').forEach((field) => {
      const name = field.dataset['field'] as FieldName;
      const msg = errors[name];
      const p = field.querySelector<HTMLElement>('.error');
      field.classList.toggle('invalid', Boolean(msg));
      if (p) {
        p.hidden = !msg;
        p.textContent = msg ?? '';
      }
      field
        .querySelector('input, textarea, select')
        ?.setAttribute('aria-invalid', msg ? 'true' : 'false');
    });
  };

  // Tidy the code when it is pasted: no spaces or line breaks.
  codeField.addEventListener('blur', () => {
    codeField.value = cleanRequestCode(codeField.value);
  });

  // The WhatsApp button carries the details written so far.
  const updateWa = () => {
    if (!wa) return;
    const number = wa.dataset['wa'];
    if (!number) return;
    const text = whatsappMessage(values() as Record<string, string>);
    wa.href = `https://wa.me/${number}?text=${encodeURIComponent(text)}`;
  };
  form.addEventListener('input', updateWa);
  updateWa();

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    errorBox.hidden = true;
    const logo = logoInput?.files?.[0] ?? null;
    const logoProblem = logo ? checkLogoMeta(logo.size, logo.type) : null;
    const result = validateActivationForm(values());
    if (!result.ok || logoProblem) {
      showErrors({
        ...(result.ok ? {} : result.errors),
        ...(logoProblem ? { logo: logoProblem } : {}),
      });
      const first = form.querySelector<HTMLElement>(
        '.field.invalid input, .field.invalid textarea, .field.invalid select',
      );
      first?.focus();
      return;
    }
    showErrors({});
    submit.disabled = true;
    submit.textContent = 'Sending…';
    void send(logo ? new FormData(form) : values());
  });

  async function send(body: Record<string, unknown> | FormData) {
    try {
      // With a logo the browser sends multipart (and sets its own content type); otherwise small JSON.
      const res = await fetch('/api/activation-request', {
        method: 'POST',
        headers:
          body instanceof FormData
            ? { accept: 'application/json' }
            : { 'content-type': 'application/json', accept: 'application/json' },
        body: body instanceof FormData ? body : JSON.stringify(body),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        reference?: string;
        logoSaved?: boolean;
        message?: string;
        errors?: Partial<Record<FieldName, string>>;
      } | null;
      if (res.ok && json?.ok && json.reference) {
        confirmRef.textContent = json.reference;
        if (json.logoSaved === false) {
          document.getElementById('confirm-logo-note')?.removeAttribute('hidden');
        }
        formArea.hidden = true;
        confirm.hidden = false;
        confirm.focus();
        window.scrollTo({ top: 0 });
        return;
      }
      if (json?.errors) showErrors(json.errors);
      fail(json?.message ?? 'We could not send your request. Please try again, or use WhatsApp.');
    } catch {
      fail('We could not reach the server. Check your internet and try again, or use WhatsApp.');
    }
  }

  function fail(message: string) {
    // A Turnstile token works once; ask for a fresh one for the next try (no-op when it is off).
    (window as unknown as { turnstile?: { reset: () => void } }).turnstile?.reset();
    errorBox.textContent = message;
    errorBox.hidden = false;
    errorBox.scrollIntoView({ block: 'center' });
    submit.disabled = false;
    submit.textContent = 'Send my request';
  }
}
