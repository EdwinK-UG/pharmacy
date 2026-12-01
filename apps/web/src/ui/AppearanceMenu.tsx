import { useEffect, useRef, useState } from 'react';
import { Icon } from './Icon.js';
import { Button, GlassPanel, Pill } from './components.js';
import { cx } from './cx.js';
import { useToast } from './toast-context.js';
import {
  measureDeviceOnce,
  setAppearance,
  useAppearance,
  type EffectsPref,
  type ThemePref,
} from './appearance.js';

const THEMES: { id: ThemePref; label: string }[] = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
];
const EFFECTS: { id: EffectsPref; label: string }[] = [
  { id: 'auto', label: 'Auto' },
  { id: 'on', label: 'On' },
  { id: 'off', label: 'Off' },
];

function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
  testId,
}: {
  label: string;
  value: T;
  options: { id: T; label: string }[];
  onChange: (v: T) => void;
  testId: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="ds-seg" data-testid={testId}>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          aria-checked={value === o.id}
          aria-current={value === o.id ? 'page' : undefined}
          data-testid={`${testId}-${o.id}`}
          onClick={() => onChange(o.id)}
          className="ds-seg-item"
          style={{ flex: 1, justifyContent: 'center' }}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * The Appearance menu in the header: colour theme and "Reduce effects" (performance mode). It also
 * takes the one-off device measurement once the app has been idle for a few seconds.
 */
export function AppearanceMenu({ idle = true }: { idle?: boolean }) {
  const { prefs, decision } = useAppearance();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const toast = useToast();

  useEffect(() => {
    // Only while the till is idle (signed in, no cart, no dialog): a busy main thread would inflate
    // the frame time. Leaving idle cancels the pending measurement; becoming idle again restarts it.
    if (!idle) return;
    const id = window.setTimeout(() => {
      void measureDeviceOnce().then((turnedOn) => {
        if (turnedOn) {
          toast(
            'Reduce effects turned on: this device was slow to redraw. Change it in Appearance.',
          );
        }
      });
    }, 4000);
    return () => window.clearTimeout(id);
  }, [toast, idle]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={root} className="relative">
      <Button
        variant="ghost"
        size="sm"
        data-testid="appearance-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Appearance"
        onClick={() => setOpen((o) => !o)}
        className={cx('!px-2.5')}
      >
        <Icon name={decision.reduced ? 'sun' : 'sparkle'} />
        <span className="ds-hide-tablet">Appearance</span>
      </Button>
      {open && (
        <GlassPanel
          level={3}
          role="dialog"
          aria-label="Appearance"
          data-testid="appearance-panel"
          className="absolute right-0 top-full z-50 mt-2 w-[min(22rem,calc(100vw-2rem))] space-y-4 p-4"
        >
          <div>
            <div className="ds-field-label">Theme</div>
            <Choice
              label="Theme"
              testId="theme-choice"
              value={prefs.theme}
              options={THEMES}
              onChange={(theme) => setAppearance({ theme })}
            />
          </div>
          <div>
            <div className="mb-1 flex items-center justify-between">
              <div className="ds-field-label !mb-0">Reduce effects</div>
              <Pill tone={decision.reduced ? 'low' : 'ok'} dot data-testid="effects-state">
                {decision.reduced ? 'Reduced' : 'Full effects'}
              </Pill>
            </div>
            <Choice
              label="Reduce effects"
              testId="effects-choice"
              value={prefs.effects}
              options={EFFECTS}
              onChange={(effects) => setAppearance({ effects })}
            />
            <p className="mt-2 text-xs text-fg-3" data-testid="effects-reason">
              {decision.reason} Reduced mode swaps the frosted glass for solid fills and switches
              off non-essential animation, so older PCs and tablets stay quick. Kept on this device
              only.
            </p>
          </div>
        </GlassPanel>
      )}
    </div>
  );
}
