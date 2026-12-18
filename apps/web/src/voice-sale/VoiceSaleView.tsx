/**
 * Owner screen for experimental Voice Sale (docs/design/voice-sale/PLAN.md, ADR-038).
 * Loaded on demand from the shell behind OwnerConfirm (`settings.manage`).
 */
import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../auth/context.js';
import { getAppLedger } from '../db/client.js';
import { Banner, Button, GlassPanel, Pill } from '../ui/components.js';
import {
  VOICE_UNAVAILABLE_MESSAGE,
  checkOnDeviceSpeechAvailability,
  installOnDeviceSpeechPack,
  type OnDeviceSpeechAvailability,
} from './speech.js';

export function VoiceSaleView() {
  const auth = useAuth();
  const canSettings = auth.can('settings.manage');
  const [enabled, setEnabled] = useState(auth.voiceSale?.enabled ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [speechStatus, setSpeechStatus] = useState<OnDeviceSpeechAvailability | 'checking'>(
    'checking',
  );
  const [installingPack, setInstallingPack] = useState(false);

  useEffect(() => {
    setEnabled(auth.voiceSale?.enabled ?? false);
  }, [auth.voiceSale?.enabled]);

  const checkSpeech = useCallback(async () => {
    setSpeechStatus('checking');
    const st = await checkOnDeviceSpeechAvailability('en-US');
    setSpeechStatus(st);
  }, []);

  useEffect(() => {
    void checkSpeech();
  }, [checkSpeech]);

  const save = async () => {
    setError(null);
    setOk(null);
    setSaving(true);
    try {
      const { bus } = await getAppLedger();
      await bus.dispatch(
        { type: 'setting.changed', payload: { key: 'voiceSale.enabled', value: enabled } },
        await auth.context(),
      );
      await auth.refresh();
      setOk(enabled ? 'Voice sale switched on for this pharmacy.' : 'Voice sale switched off.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const installPack = async () => {
    setInstallingPack(true);
    setError(null);
    try {
      const installed = await installOnDeviceSpeechPack('en-US');
      if (!installed) {
        setError('Could not download the on-device English speech pack on this computer.');
      }
      await checkSpeech();
    } finally {
      setInstallingPack(false);
    }
  };

  if (!canSettings) {
    return <p className="text-sm text-fg-2">Your role cannot open the voice sale screen.</p>;
  }

  return (
    <div className="space-y-4" data-testid="voice-sale-view">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-semibold">Voice sale</h1>
        <Pill tone="neutral">Experimental</Pill>
      </div>

      {error && (
        <Banner tone="expired" role="alert" data-testid="voice-sale-error">
          {error}
        </Banner>
      )}
      {ok && (
        <Banner tone="ok" role="status" data-testid="voice-sale-saved">
          {ok}
        </Banner>
      )}

      <GlassPanel className="space-y-4 p-4 text-sm" data-testid="voice-sale-settings">
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            data-testid="voice-sale-enabled"
          />
          <span>
            <span className="font-medium">Switch Voice sale on for this pharmacy</span>
            <span className="block text-fg-3">
              Adds a &ldquo;Voice sale&rdquo; button on the Sell screen for anyone allowed to sell.
              Nothing goes into the cart until the dispenser checks and confirms each line.
            </span>
          </span>
        </label>

        <Banner tone="low">
          <strong>Update every till first:</strong> a device on an older version stops syncing when
          it meets this setting or a voice-sale record, until it is updated.
        </Banner>

        <div className="space-y-1 text-fg-2">
          <p className="font-medium text-fg-1">Privacy and on-device speech</p>
          <p>
            On-device speech stays on this computer. Audio is never uploaded to a server, stored, or
            logged, and the spoken text is cleared as soon as items are added or the panel closes.
          </p>
          <p>
            Version 1 understands English medicine names, quantities, units, and regimens (such as
            1x3x7) using deterministic rules only — no AI model decides anything.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            onClick={() => void save()}
            disabled={saving}
            data-testid="voice-sale-save"
          >
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </GlassPanel>

      <GlassPanel className="space-y-3 p-4 text-sm" data-testid="voice-sale-speech-status">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium">On-device speech on this computer</span>
          <Pill
            tone={
              speechStatus === 'available'
                ? 'ok'
                : speechStatus === 'downloadable' || speechStatus === 'downloading'
                  ? 'low'
                  : 'neutral'
            }
          >
            {speechStatus === 'checking'
              ? 'Checking…'
              : speechStatus === 'available'
                ? 'Ready on this computer'
                : speechStatus === 'downloadable'
                  ? 'Language pack available'
                  : speechStatus === 'downloading'
                    ? 'Downloading…'
                    : 'Not available'}
          </Pill>
        </div>
        {speechStatus === 'available' && (
          <p className="text-fg-2">
            On-device English speech recognition is ready on this computer. Speech is processed
            locally and never leaves the device.
          </p>
        )}
        {speechStatus === 'downloadable' && (
          <div className="space-y-2">
            <p className="text-fg-2">
              This browser supports on-device English speech after downloading the local language
              pack once.
            </p>
            <Button
              size="sm"
              onClick={() => void installPack()}
              disabled={installingPack}
              data-testid="voice-sale-install-pack"
            >
              {installingPack ? 'Downloading pack…' : 'Download on-device English voice pack'}
            </Button>
          </div>
        )}
        {speechStatus === 'unavailable' && <p className="text-fg-2">{VOICE_UNAVAILABLE_MESSAGE}</p>}
      </GlassPanel>
    </div>
  );
}
