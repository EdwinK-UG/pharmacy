import type { PatientListRow } from '@dawa/core';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AuthContext, type AuthContextValue } from '../auth/context.js';
import { ContactPanel } from './ContactPanel.js';
import { PatientDetailsPanel } from './PatientDetails.js';
import { PrescriptionFlow } from './PrescriptionFlow.js';
import { SellPatientBar } from './SellPatientBar.js';

const ROW: PatientListRow = {
  id: 'pat-01TESTPATIENT00000000001',
  name: 'Jane Test',
  phone: '+256772123456',
  active: true,
  consentContact: true,
  consentCloudReading: false,
  lastContactedAt: null,
  erased: false,
};

function auth(can: string[]): AuthContextValue {
  return {
    user: { id: 'usr-1', displayName: 'Test User', role: 'cashier', initials: null },
    can: (p: string) => can.includes(p),
    requestApproval: () => Promise.resolve(null),
  } as unknown as AuthContextValue;
}

const withAuth = (can: string[], node: React.ReactNode) =>
  renderToStaticMarkup(<AuthContext.Provider value={auth(can)}>{node}</AuthContext.Provider>);

describe('ContactPanel', () => {
  const props = {
    patientId: ROW.id,
    name: ROW.name,
    phoneE164: ROW.phone,
    contactConsent: true,
    canRecordConsent: false,
    onRecordConsent: () => undefined,
    onContacted: () => undefined,
  };

  it('offers WhatsApp and SMS with an editable, prefilled, drug-free message once consent is on file', () => {
    const html = renderToStaticMarkup(<ContactPanel {...props} />);
    expect(html).toContain('data-testid="contact-whatsapp"');
    expect(html).toContain('href="https://wa.me/256772123456?text=Hello%20Jane');
    expect(html).toContain('data-testid="contact-sms"');
    expect(html).toContain('href="sms:+256772123456?body=Hello%20Jane');
    expect(html).toContain('<textarea');
    expect(html).toContain('Refill due');
    expect(html).toContain('nothing');
  });

  it('shows neither button without the contact consent, and says why', () => {
    const html = renderToStaticMarkup(<ContactPanel {...props} contactConsent={false} />);
    expect(html).not.toContain('contact-whatsapp');
    expect(html).not.toContain('contact-sms');
    expect(html).toContain('data-testid="contact-no-consent"');
    expect(html).not.toContain('contact-record-consent'); // a cashier cannot record consent
    const asEditor = renderToStaticMarkup(
      <ContactPanel {...props} contactConsent={false} canRecordConsent />,
    );
    expect(asEditor).toContain('contact-record-consent');
  });

  it('shows nothing to send to when there is no phone number', () => {
    const html = renderToStaticMarkup(<ContactPanel {...props} phoneE164={null} />);
    expect(html).toContain('contact-no-phone');
    expect(html).not.toContain('wa.me');
  });
});

describe('PatientDetailsPanel by permission', () => {
  const panel = (can: string[]) =>
    withAuth(
      can,
      <PatientDetailsPanel row={ROW} onChanged={() => undefined} onErased={() => undefined} />,
    );

  it('a cashier (lookup only) sees name, phone and contact, and no way to open health or history', () => {
    const html = panel(['patients.lookup']);
    expect(html).toContain('data-testid="pd-name"');
    expect(html).toContain('contact-panel');
    expect(html).toContain('data-testid="pd-limited"');
    expect(html).not.toContain('pd-open-details');
    expect(html).not.toContain('pd-open-history');
    expect(html).not.toContain('pd-erase');
  });

  it('a pharmacist sees the buttons that open health details and history, each flagged as recorded', () => {
    const html = panel(['patients.lookup', 'patients.view', 'patients.edit']);
    expect(html).toContain('pd-open-details');
    expect(html).toContain('pd-open-history');
    expect(html).toContain('written to the audit trail');
    expect(html).toContain('opening it is recorded');
    expect(html).toContain('pd-erase');
    // Nothing health-related is on the page before it is opened.
    expect(html).not.toContain('pd-allergies');
  });
});

describe('SellPatientBar', () => {
  it('keeps the old customer box (#pos-customer) and links nothing until a patient is picked', () => {
    const html = withAuth(
      ['patients.lookup'],
      <SellPatientBar
        label=""
        patientId={null}
        inputRef={{ current: null }}
        onChange={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('id="pos-customer"');
    expect(html).not.toContain('pos-patient-linked');
  });

  it('shows a linked badge once a patient is picked', () => {
    const html = withAuth(
      ['patients.lookup'],
      <SellPatientBar
        label="Jane Test"
        patientId={ROW.id}
        inputRef={{ current: null }}
        onChange={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('pos-patient-linked');
  });
});

describe('PrescriptionFlow (first screen)', () => {
  const flow = (patient: { id: string; name: string } | null) =>
    withAuth(
      ['patients.edit', 'patients.view', 'patients.lookup'],
      <PrescriptionFlow patient={patient} onClose={() => undefined} />,
    );

  it('offers a camera or file, online reading, and entering by hand; saves nothing yet', () => {
    const html = flow({ id: ROW.id, name: ROW.name });
    expect(html).toContain('data-testid="rx-capture"');
    expect(html).toContain('accept="image/*"');
    expect(html).toContain('capture="environment"');
    expect(html).toContain('data-testid="rx-read"');
    expect(html).toContain('data-testid="rx-by-hand"');
    expect(html).toContain('Nothing is saved until you confirm');
    // No reading is possible before there is a photo (and the consent check has run).
    expect(html).toMatch(/data-testid="rx-read"[^>]*disabled/);
    expect(html).not.toContain('data-testid="rx-review"');
  });
});
