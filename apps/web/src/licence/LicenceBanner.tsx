import { EULA_VERSION } from '@dawa/licensing';
import { Banner } from '../ui/components.js';
import { useLicence } from './context.js';

const DAY_MS = 86_400_000;

/** One line under the header whenever the licence needs attention. Selling itself is enforced in the core. */
export function LicenceBanner({ onOpenLicence }: { onOpenLicence: () => void }) {
  const { status, eulaAccepted, clockBehindMs, otherComputer } = useLicence();
  if (!status) return null;
  const notes: { key: string; tone: 'red' | 'amber' | 'slate'; text: string }[] = [];
  if (status.state === 'invalid' || status.state === 'read_only') {
    notes.push({ key: status.state, tone: 'red', text: status.message });
  } else if (status.state === 'grace') {
    notes.push({ key: 'grace', tone: 'amber', text: status.message });
  } else if (status.state === 'maintenance_lapsed') {
    notes.push({ key: 'maintenance_lapsed', tone: 'slate', text: status.message });
  }
  if (status.canSell && !eulaAccepted) {
    notes.push({
      key: 'eula',
      tone: 'amber',
      text: `The licence agreement (version ${EULA_VERSION}) has not been accepted yet.`,
    });
  }
  if (clockBehindMs > DAY_MS) {
    notes.push({
      key: 'clock',
      tone: 'amber',
      text: `This computer's clock is ${String(Math.floor(clockBehindMs / DAY_MS))} day(s) behind the last recorded activity. Check the date and time.`,
    });
  }
  if (otherComputer) {
    notes.push({
      key: 'other-computer',
      tone: 'amber',
      text: 'This computer is not the one the licence was set up on. If DawaTill moved to this computer, send your supplier the activation request code again.',
    });
  }
  if (notes.length === 0) return null;
  const tone = { red: 'expired', amber: 'low', slate: 'brand' } as const;
  return (
    <div
      data-testid="licence-banner"
      data-state={status.state}
      className="mx-3 mt-3 space-y-2 md:mx-4 xl:mx-5"
    >
      {notes.map((n) => (
        <Banner key={n.key} tone={tone[n.tone]} role="status">
          <span data-testid={`licence-banner-${n.key}`}>{n.text}</span>{' '}
          <button type="button" onClick={onOpenLicence} className="font-bold underline">
            Licence
          </button>
        </Banner>
      ))}
    </div>
  );
}
