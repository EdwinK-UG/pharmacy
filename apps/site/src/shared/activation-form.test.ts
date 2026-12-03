import { describe, expect, it } from 'vitest';
import { parseActivationRequestCode } from '@dawa/licensing';
import {
  checkRequestCodeShape,
  cleanRequestCode,
  codeFromHash,
  validateActivationForm,
  whatsappMessage,
} from './activation-form.js';
import { GOOD_FORM, makeRealRequestCode } from './test-helpers.js';

const code = makeRealRequestCode();

describe('request code shape', () => {
  it('accepts a genuine code from @dawa/licensing (which also verifies it)', () => {
    expect(checkRequestCodeShape(code)).toBeNull();
    expect(parseActivationRequestCode(code).deviceId).toBe('dev-test-1');
  });
  it('cleans spaces, line breaks and zero-width characters from a pasted code', () => {
    const messy = `  ${code.slice(0, 40)}\n${code.slice(40, 90)}\u200b ${code.slice(90)} `;
    expect(cleanRequestCode(messy)).toBe(code);
  });
  it('explains the common mistakes in plain words', () => {
    expect(checkRequestCodeShape('')).toMatch(/paste/i);
    expect(checkRequestCodeShape('DAWA-LIC-abc')).toMatch(/start with DAWA-REQ-/);
    expect(checkRequestCodeShape(code.slice(0, 60))).toMatch(/cut short/);
    expect(checkRequestCodeShape(`DAWA-REQ-${'!'.repeat(150)}`)).toMatch(/characters/);
    expect(checkRequestCodeShape(`DAWA-REQ-${'A'.repeat(150)}`)).toMatch(/damaged|does not look/);
  });
  it('reads #code= from the address fragment, rejecting anything else', () => {
    expect(codeFromHash(`#code=${code}`)).toBe(code);
    expect(codeFromHash(`#code=${encodeURIComponent(code)}`)).toBe(code);
    expect(codeFromHash('#code=not-a-code')).toBe('');
    expect(codeFromHash('')).toBe('');
  });
});

describe('validateActivationForm', () => {
  it('accepts a complete form and cleans it', () => {
    const r = validateActivationForm({ ...GOOD_FORM(code), pharmacyName: '  Sunrise   Pharmacy ' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.pharmacyName).toBe('Sunrise Pharmacy');
      expect(r.value.computers).toBe(2);
      expect(r.value.consent).toBe(true);
    }
  });
  it('needs the required fields and the consent tick', () => {
    const r = validateActivationForm({});
    expect(r.ok).toBe(false);
    if (!r.ok) {
      for (const f of [
        'requestCode',
        'pharmacyName',
        'town',
        'district',
        'contactName',
        'phone',
        'email',
        'computers',
        'consent',
      ]) {
        expect(r.errors).toHaveProperty(f);
      }
      expect(r.errors).not.toHaveProperty('ndaLicenceNo');
      expect(r.errors).not.toHaveProperty('heardFrom');
    }
  });
  it('rejects bad phone, e-mail, computers, heardFrom and oversize text', () => {
    const r = validateActivationForm({
      ...GOOD_FORM(code),
      phone: '12',
      email: 'jane@',
      computers: '0',
      heardFrom: 'telepathy',
      notes: 'x'.repeat(1501),
      pharmacyName: 'x'.repeat(500),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(Object.keys(r.errors).sort()).toEqual([
        'computers',
        'email',
        'heardFrom',
        'notes',
        'pharmacyName',
        'phone',
      ]);
    }
  });
  it('accepts international phone formats and checkbox values', () => {
    expect(
      validateActivationForm({ ...GOOD_FORM(code), phone: '+256 700 000 000', consent: 'on' }).ok,
    ).toBe(true);
    expect(validateActivationForm({ ...GOOD_FORM(code), consent: false }).ok).toBe(false);
  });
});

describe('whatsappMessage', () => {
  it('contains the code and the details, and skips empty lines', () => {
    const text = whatsappMessage({
      pharmacyName: 'Sunrise',
      town: 'Ntinda',
      ndaLicenceNo: '',
      requestCode: ` ${code} `,
    });
    expect(text).toContain('Pharmacy: Sunrise');
    expect(text).not.toContain('NDA premises licence no.');
    expect(text.endsWith(code)).toBe(true);
  });
});

describe('logo checks', () => {
  it('recognises PNG, JPEG and WebP by their first bytes only', async () => {
    const { sniffLogoType, checkLogoMeta } = await import('./activation-form.js');
    expect(sniffLogoType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
      'image/png',
    );
    expect(sniffLogoType(new Uint8Array([0xff, 0xd8, 0xff]))).toBe('image/jpeg');
    expect(
      sniffLogoType(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])),
    ).toBe('image/webp');
    expect(sniffLogoType(new TextEncoder().encode('<svg></svg>'))).toBeNull();
    expect(sniffLogoType(new TextEncoder().encode('GIF89a......'))).toBeNull();
    expect(sniffLogoType(new Uint8Array([]))).toBeNull();
    // RIFF but not WebP (for example a WAV file)
    expect(
      sniffLogoType(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45])),
    ).toBeNull();
    expect(checkLogoMeta(0, '')).toBeNull();
    expect(checkLogoMeta(3 * 1024 * 1024, 'image/png')).toMatch(/2 MB/);
    expect(checkLogoMeta(100, 'image/svg+xml')).toMatch(/PNG, JPEG or WebP/);
    expect(checkLogoMeta(100, 'image/webp')).toBeNull();
  });
});
