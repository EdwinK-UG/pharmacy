import {
  buildSmsUrl,
  buildWhatsAppUrl,
  CONTACT_TEMPLATES,
  formatUgandaPhone,
  renderContactMessage,
  type ContactChannel,
  type ContactTemplate,
} from '@dawa/core';
import { useState } from 'react';
import { openExternalUrl, copyText } from '../backup/openExternal.js';
import { isTauriRuntime } from '../pwa.js';
import { useTenantIdentity } from '../tenant.js';
import { Banner, Button, FieldLabel } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { recordContact } from './data.js';

/**
 * WhatsApp and SMS from the staff's OWN phone or app (ADR-023 section 4). The text is prepared
 * here and can be edited; the link opens `wa.me` or the `sms:` app. Nothing is sent by DawaTill or
 * its servers, there is no paid API and no credit. We log "contacted via X by user at time" and
 * never the message. The stock wording names no medicine or condition (shared phones).
 */
export function ContactPanel({
  patientId,
  name,
  phoneE164,
  contactConsent,
  canRecordConsent,
  onRecordConsent,
  onContacted,
}: {
  patientId: string;
  name: string;
  phoneE164: string | null;
  contactConsent: boolean;
  canRecordConsent: boolean;
  onRecordConsent: () => void;
  onContacted: () => void;
}) {
  const tenant = useTenantIdentity();
  const shop = tenant.tradingName;
  const [templateId, setTemplateId] = useState<ContactTemplate['id']>('refill_due');
  const template =
    CONTACT_TEMPLATES.find((t) => t.id === templateId) ?? (CONTACT_TEMPLATES[0] as ContactTemplate);
  const [text, setText] = useState(() => renderContactMessage(template, name, shop));
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const desktop = isTauriRuntime();

  if (!phoneE164) {
    return (
      <Banner tone="low" data-testid="contact-no-phone">
        This patient has no phone number, so there is nobody to message.
      </Banner>
    );
  }
  if (!contactConsent) {
    return (
      <Banner tone="low" data-testid="contact-no-consent">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>
            No consent to be contacted is on file for this patient, so WhatsApp and SMS are switched
            off.
          </span>
          {canRecordConsent && (
            <Button size="sm" data-testid="contact-record-consent" onClick={onRecordConsent}>
              Record consent to be contacted
            </Button>
          )}
        </div>
      </Banner>
    );
  }

  const log = (channel: ContactChannel) => {
    setError(null);
    void recordContact(patientId, channel, templateId).then(onContacted, (err: unknown) =>
      setError(err instanceof Error ? err.message : String(err)),
    );
  };
  const waUrl = buildWhatsAppUrl(phoneE164, text);
  const smsUrl = buildSmsUrl(phoneE164, text);

  return (
    <div className="space-y-3" data-testid="contact-panel">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <FieldLabel htmlFor="contact-template">Message</FieldLabel>
          <select
            id="contact-template"
            data-testid="contact-template"
            className="ds-input"
            value={templateId}
            onChange={(e) => {
              const id = e.target.value as ContactTemplate['id'];
              setTemplateId(id);
              const t = CONTACT_TEMPLATES.find((x) => x.id === id);
              if (t) setText(renderContactMessage(t, name, shop));
            }}
          >
            {CONTACT_TEMPLATES.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </div>
        <div className="text-sm text-fg-3">To {formatUgandaPhone(phoneE164)}</div>
      </div>
      <div>
        <FieldLabel htmlFor="contact-text">Text (edit it before you send)</FieldLabel>
        <textarea
          id="contact-text"
          data-testid="contact-text"
          className="ds-input min-h-24 w-full"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <p className="mt-1 text-xs text-fg-3">
          Please keep medicine and illness names out of messages: other people may read the phone.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {desktop ? (
          <Button
            variant="success"
            data-testid="contact-whatsapp"
            onClick={() => {
              log('whatsapp');
              void openExternalUrl(waUrl).catch(() => undefined);
            }}
          >
            <Icon name="cloud" size={16} />
            WhatsApp
          </Button>
        ) : (
          <a
            className="ds-btn"
            data-variant="success"
            data-size="md"
            data-testid="contact-whatsapp"
            href={waUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => log('whatsapp')}
          >
            <Icon name="cloud" size={16} />
            WhatsApp
          </a>
        )}
        {!desktop && (
          <a
            className="ds-btn"
            data-variant="secondary"
            data-size="md"
            data-testid="contact-sms"
            href={smsUrl}
            onClick={() => log('sms')}
          >
            <Icon name="bell" size={16} />
            SMS
          </a>
        )}
        <Button
          variant="ghost"
          data-testid="contact-copy"
          onClick={() =>
            void copyText(text).then((ok) => {
              setCopied(ok);
            })
          }
        >
          {copied ? 'Copied' : 'Copy text'}
        </Button>
      </div>
      <p className="text-xs text-fg-3">
        Opens your own WhatsApp or messaging app on this device. DawaTill sends nothing and does not
        keep the message; it only records who contacted the patient, how, and when.
        {desktop ? ' SMS needs a phone: open this screen in the web app on a phone.' : ''}
      </p>
      {error && (
        <div role="alert" className="text-sm text-[var(--st-expired-ink)]">
          {error}
        </div>
      )}
    </div>
  );
}
