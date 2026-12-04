import { loadSettings, type ReadingMode } from '@dawa/core';
import { useEffect, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { Pill } from '../ui/components.js';
import { useOnline } from '../ui/use-online.js';
import { setSessionChoice, statusLabel, useReadingChoiceState } from './choice.js';
import {
  effectiveReadingMode,
  getDeviceReadingOverride,
  setDeviceReadingOverride,
} from './mode.js';

const TITLE: Record<ReadingMode, string> = {
  cloud: 'Cloud reading — online, most accurate',
  offline: 'Offline reading — on this computer',
};

/**
 * Next to every capture button (ADR-022): "Cloud | Offline" for this capture, starting from the
 * Settings value, with a status chip, and "make this my default" once it differs.
 */
export function ReadingToggle({
  testId = 'reading',
  chipOnly = false,
}: {
  testId?: string;
  /** Only the status chip (a small button inside a table row); the choice is made elsewhere. */
  chipOnly?: boolean;
}) {
  const { session, allowance } = useReadingChoiceState();
  const online = useOnline();
  const [shop, setShop] = useState<ReadingMode>('cloud');
  const [device, setDevice] = useState<ReadingMode | null>(() => getDeviceReadingOverride());

  useEffect(() => {
    let live = true;
    getAppLedger()
      .then(({ db }) => loadSettings(db))
      .then((s) => live && setShop(s.reading.mode))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);

  const base = effectiveReadingMode(shop, device);
  const mode = session ?? base;
  const chip = statusLabel(mode, online, allowance);
  if (chipOnly) {
    return (
      <Pill tone={chip.tone} data-testid={`${testId}-status`} title={TITLE[mode]}>
        {chip.text}
      </Pill>
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-2" data-testid={`${testId}-toggle`}>
      <span className="ds-seg" role="group" aria-label="How to read the photo">
        {(['cloud', 'offline'] as const).map((m) => (
          <button
            key={m}
            type="button"
            className="ds-seg-item"
            data-testid={`${testId}-mode-${m}`}
            aria-pressed={mode === m}
            aria-current={mode === m ? 'page' : undefined}
            title={TITLE[m]}
            onClick={() => setSessionChoice(m === base ? null : m)}
          >
            {m === 'cloud' ? 'Cloud' : 'Offline'}
          </button>
        ))}
      </span>
      <Pill tone={chip.tone} data-testid={`${testId}-status`} title={TITLE[mode]}>
        {chip.text}
      </Pill>
      {mode !== base && (
        <button
          type="button"
          className="text-xs underline text-fg-3"
          data-testid={`${testId}-make-default`}
          onClick={() => {
            setDeviceReadingOverride(mode);
            setDevice(mode);
            setSessionChoice(null);
          }}
        >
          Make this my default
        </button>
      )}
    </span>
  );
}
