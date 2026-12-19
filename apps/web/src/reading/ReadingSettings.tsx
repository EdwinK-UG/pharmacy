import { loadSettings, type ReadingMode } from '@dawa/core';
import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../auth/context.js';
import { getAppLedger } from '../db/client.js';
import type { CloudReaderProvider } from '@dawa/cloud-reading';
import { refreshCloudMaxAvailable } from './cloud-client.js';
import {
  getCloudMaxAvailable,
  getDeviceCloudMax,
  getDeviceCloudProvider,
  getDeviceReadingOverride,
  setDeviceCloudMax,
  setDeviceCloudProvider,
  setDeviceReadingOverride,
} from './mode.js';

const READING_LABEL: Record<ReadingMode, string> = {
  cloud: 'Cloud reading — online, most accurate',
  offline: 'Offline reading — on this computer',
};

/**
 * "Reading": how invoice and pack photos are read. The owner sets it for the shop; one computer
 * can choose differently for itself (for example a till with poor internet). Cloud is the default.
 */
export function ReadingSettings({
  dispatch,
}: {
  /** Runs a ledger command with the signed-in person's context (UsersView's own). */
  dispatch: (cmd: {
    type: 'setting.changed';
    payload: { key: 'reading.mode'; value: ReadingMode };
  }) => Promise<void>;
}) {
  const { can } = useAuth();
  const [shop, setShop] = useState<ReadingMode>('cloud');
  const [device, setDevice] = useState<ReadingMode | null>(() => getDeviceReadingOverride());
  const [provider, setProvider] = useState<CloudReaderProvider | null>(() =>
    getDeviceCloudProvider(),
  );
  const [max, setMax] = useState<boolean>(() => getDeviceCloudMax());
  // Max is offered only where the reader server has it on (ADR-040); asked once on opening.
  const [maxAvailable, setMaxAvailable] = useState<boolean>(() => getCloudMaxAvailable());
  useEffect(() => {
    let live = true;
    void refreshCloudMaxAvailable().then((on) => {
      if (live) setMaxAvailable(on);
    });
    return () => {
      live = false;
    };
  }, []);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { db } = await getAppLedger();
    setShop((await loadSettings(db)).reading.mode);
  }, []);
  useEffect(() => {
    void load().catch(() => undefined);
  }, [load]);

  const canManage = can('settings.manage');
  const f = 'rounded border border-slate-300 px-2 py-1 text-sm';
  return (
    <section className="space-y-2" data-testid="reading-settings">
      <h3 className="font-semibold">Reading</h3>
      <p className="text-xs text-slate-500">
        How invoice and pack photos are read. Cloud reading sends the photo over the internet to the
        DawaTill cloud reader (processed by Google or DeepSeek, not stored by us). On Google&apos;s
        free service, Google may use the photos to improve its products. Offline reading never
        leaves this computer.
      </p>
      <label className="flex flex-wrap items-center gap-2 text-sm">
        For the whole shop
        <select
          data-testid="reading-shop-mode"
          className={f}
          disabled={!canManage}
          value={shop}
          onChange={(e) => {
            const value = e.target.value as ReadingMode;
            setError(null);
            void dispatch({ type: 'setting.changed', payload: { key: 'reading.mode', value } })
              .then(() => setShop(value))
              .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
          }}
        >
          <option value="cloud">{READING_LABEL.cloud}</option>
          <option value="offline">{READING_LABEL.offline}</option>
        </select>
      </label>
      <label className="flex flex-wrap items-center gap-2 text-sm">
        On this computer
        <select
          data-testid="reading-device-mode"
          className={f}
          value={device ?? 'shop'}
          onChange={(e) => {
            const v = e.target.value;
            const next = v === 'cloud' || v === 'offline' ? v : null;
            setDeviceReadingOverride(next);
            setDevice(next);
          }}
        >
          <option value="shop">Same as the shop</option>
          <option value="cloud">{READING_LABEL.cloud}</option>
          <option value="offline">{READING_LABEL.offline}</option>
        </select>
      </label>
      <label className="flex flex-wrap items-center gap-2 text-sm">
        Cloud reader on this computer
        <select
          data-testid="reading-device-provider"
          className={f}
          value={provider ?? 'auto'}
          onChange={(e) => {
            const v = e.target.value;
            const next = v === 'gemini' || v === 'deepseek' ? v : null;
            setDeviceCloudProvider(next);
            setProvider(next);
          }}
        >
          <option value="auto">Let DawaTill choose</option>
          <option value="gemini">Gemini (Google)</option>
          <option value="deepseek">DeepSeek</option>
        </select>
      </label>
      {maxAvailable && (
        <>
          <label className="flex flex-wrap items-center gap-2 text-sm">
            <input
              type="checkbox"
              data-testid="reading-device-max"
              checked={max}
              onChange={(e) => {
                setDeviceCloudMax(e.target.checked);
                setMax(e.target.checked);
              }}
            />
            Cloud reading Max for invoices on this computer
          </label>
          <p className="text-xs text-slate-600">
            Max reads each invoice page, checks it against the photo a second time, then picks the
            most likely of your own products for lines DawaTill could not match. Only product names,
            strengths, forms and pack sizes are sent for that, never prices or stock. It takes
            longer and counts as three pages. You still check and tick every line.
          </p>
        </>
      )}
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
    </section>
  );
}
