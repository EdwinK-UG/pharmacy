import { EULA_VERSION } from '@dawa/licensing';
import { useLicence } from './context.js';

const DAY_MS = 86_400_000;

/** One line under the header whenever the licence needs attention. Selling itself is enforced in the core. */
export function LicenceBanner({ onOpenLicence }: { onOpenLicence: () => void }) {
  const { status, eulaAccepted, clockBehindMs } = useLicence();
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
  if (notes.length === 0) return null;
  const tone = {
    red: 'bg-red-600 text-white',
    amber: 'bg-amber-100 text-amber-950',
    slate: 'bg-slate-200 text-slate-800',
  };
  return (
    <div data-testid="licence-banner" data-state={status.state}>
      {notes.map((n) => (
        <div key={n.key} className={`px-6 py-2 text-sm ${tone[n.tone]}`}>
          <span data-testid={`licence-banner-${n.key}`}>{n.text}</span>{' '}
          <button type="button" onClick={onOpenLicence} className="font-semibold underline">
            Licence
          </button>
        </div>
      ))}
    </div>
  );
}
