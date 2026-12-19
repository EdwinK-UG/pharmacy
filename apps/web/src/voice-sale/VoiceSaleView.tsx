/**
 * Owner screen for experimental Voice Sale (docs/design/voice-sale/PLAN.md, ADR-038).
 * Loaded on demand from the shell behind OwnerConfirm (`settings.manage`).
 */
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { browserWhisperOn } from '../guided-sale/flag.js';
import { useAuth } from '../auth/context.js';
import { getAppLedger } from '../db/client.js';
import { Banner, Button, GlassPanel, Input, Pill } from '../ui/components.js';
import { isTauriRuntime } from '../pwa.js';
import { VOICE_UNAVAILABLE_MESSAGE, chooseSpeechEngine, type SpeechEngine } from './speech.js';
import type { ModelProgress } from './desktop-speech.js';
import { SpeechPackPrompt } from './SpeechPackPrompt.js';
import { CloudSpeechSetting } from './CloudSpeechSetting.js';
import { LearningSetting } from './LearningSetting.js';
import { TalkKeySetting } from './TalkKeySetting.js';

const WhisperDownload = lazy(() => import('./WhisperDownload.js'));
const formatSize = (bytes: number) => `${(bytes / 1024 ** 2).toFixed(1)} MiB`;

export function VoiceSaleView() {
  const auth = useAuth();
  const canSettings = auth.can('settings.manage');
  const [enabled, setEnabled] = useState(auth.voiceSale?.enabled ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [speech, setSpeech] = useState<SpeechEngine>();
  const owner = canSettings && !auth.locked && auth.user?.role === 'owner' ? auth.user.id : null;
  const unchanged = enabled === (auth.voiceSale?.enabled ?? false);
  const [modelUrl, setModelUrl] = useState('');
  const [modelSha256, setModelSha256] = useState('');
  const [modelAction, setModelAction] = useState<'install' | 'remove'>();
  const [progress, setProgress] = useState<ModelProgress | null>(null);
  const desktop = isTauriRuntime();
  const browserTest = !!owner && browserWhisperOn(auth.user?.role);
  const browser = speech?.source === 'on_device_whisper' ? null : speech?.browser;

  useEffect(() => {
    setEnabled(auth.voiceSale?.enabled ?? false);
  }, [auth.voiceSale?.enabled]);

  const [check, setCheck] = useState(0);
  const checkSpeech = useCallback(() => setCheck((n) => n + 1), []);

  useEffect(() => {
    if (!canSettings) return;
    const lifetime = new AbortController();
    setSpeech(undefined);
    void chooseSpeechEngine(undefined, undefined, {
      browserTest: browserTest ? lifetime.signal : undefined,
    }).then((choice) => {
      if (!lifetime.signal.aborted) setSpeech(choice);
    });
    return () => lifetime.abort();
  }, [canSettings, browserTest, check, owner]);

  useEffect(() => {
    if (modelAction !== 'install') return;
    let live = true;
    const poll = () => {
      void import('./desktop-speech.js')
        .then((bridge) => bridge.desktopModelProgress())
        .then((value) => {
          if (live) setProgress(value);
        })
        .catch(() => undefined);
    };
    poll();
    const timer = window.setInterval(poll, 350);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [modelAction]);

  const changeModel = async (action: 'install' | 'remove') => {
    if (!desktop || !owner || modelAction) return;
    setError(null);
    setOk(null);
    setProgress(null);
    setModelAction(action);
    try {
      const bridge = await import('./desktop-speech.js');
      if (action === 'install') {
        await bridge.installDesktopModel(owner, modelUrl.trim(), modelSha256.trim());
        setOk('Speech model installed and verified.');
      } else {
        await bridge.removeDesktopModel(owner);
        setOk('Speech model removed from this computer.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      checkSpeech();
      setModelAction(undefined);
    }
  };

  const save = async () => {
    if (!canSettings || unchanged || saving) return;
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
          <strong>Update every till before saving.</strong> A device on an older version stops
          syncing when it meets this setting or a voice-sale record, until it is updated.
        </Banner>

        <div className="space-y-1 text-fg-2">
          <p className="font-medium text-fg-1">Privacy and on-device speech</p>
          <p>
            On-device speech stays on this computer. Audio is never uploaded to a server, stored, or
            logged. The spoken text is cleared when items are added, the panel closes, or the till
            is locked or signed out.
          </p>
          <p>
            Check the products, quantities, units and any spoken regimen on the confirmation screen
            before adding items.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            onClick={() => void save()}
            disabled={saving || unchanged}
            data-testid="voice-sale-save"
          >
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </GlassPanel>

      <GlassPanel className="space-y-3 p-4 text-sm" data-testid="voice-sale-speech-status">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium">Speech engine on this computer</span>
          <Pill tone={speech && speech.source !== 'typed' ? 'ok' : 'neutral'}>
            {!speech
              ? 'Checking…'
              : speech.source === 'on_device_whisper'
                ? 'Whisper'
                : speech.source === 'on_device'
                  ? 'Browser speech on this device'
                  : 'Typing'}
          </Pill>
        </div>
        {speech?.model.state === 'ready' && (
          <p className="text-fg-2">
            Verified Whisper model installed · {formatSize(speech.model.bytes)}
          </p>
        )}
        {browserTest && speech && speech.source !== 'on_device_whisper' && (
          <>
            <p role="status" className="text-fg-2">
              {speech.notice}
            </p>
            {(speech.whisperIssue === 'missing' || speech.whisperIssue === 'load') && (
              <Suspense fallback={null}>
                <WhisperDownload repair={speech.whisperIssue === 'load'} onChanged={checkSpeech} />
              </Suspense>
            )}
          </>
        )}
        {desktop && speech?.model.state === 'missing' && (
          <p className="text-fg-2">Model not installed.</p>
        )}
        {desktop && speech?.model.state === 'invalid' && (
          <p className="text-fg-2">The model could not be verified or loaded. Reinstall it here.</p>
        )}
        {desktop && speech?.model.state === 'unavailable' && (
          <p className="text-fg-2">The desktop speech engine is unavailable.</p>
        )}
        {desktop && speech?.model.state === 'unsupportedCpu' && (
          <p className="text-fg-2">This computer’s CPU cannot run the desktop Whisper engine.</p>
        )}
        {(browser === 'downloadable' || browser === 'downloading') && (
          <p>
            <SpeechPackPrompt status={browser} onChanged={() => void checkSpeech()} />
          </p>
        )}
        {!browserTest && browser === 'unavailable' && (
          <p className="text-fg-2">{VOICE_UNAVAILABLE_MESSAGE}</p>
        )}
        {speech && <TalkKeySetting />}
        {owner && <CloudSpeechSetting />}
        {owner && <LearningSetting />}

        {desktop &&
          owner &&
          speech &&
          ['missing', 'invalid', 'ready'].includes(speech.model.state) && (
            <form
              className="space-y-3 border-t border-slate-200 pt-3"
              onSubmit={(event) => {
                event.preventDefault();
                void changeModel('install');
              }}
            >
              <label className="block space-y-1">
                <span>Model URL</span>
                <Input
                  type="url"
                  placeholder="https://"
                  value={modelUrl}
                  onChange={(event) => setModelUrl(event.target.value)}
                  disabled={Boolean(modelAction)}
                  required
                />
              </label>
              <label className="block space-y-1">
                <span>Expected SHA-256</span>
                <Input
                  value={modelSha256}
                  pattern="[0-9A-Fa-f]{64}"
                  maxLength={64}
                  onChange={(event) => setModelSha256(event.target.value)}
                  disabled={Boolean(modelAction)}
                  required
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <Button type="submit" variant="primary" disabled={Boolean(modelAction)}>
                  Install speech model
                </Button>
                {(speech.model.state === 'ready' || speech.model.state === 'invalid') && (
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={Boolean(modelAction)}
                    onClick={() => void changeModel('remove')}
                  >
                    Remove model
                  </Button>
                )}
              </div>
              {modelAction === 'install' && (
                <div role="status" className="space-y-1">
                  <progress
                    aria-label="Speech model download"
                    className="w-full"
                    max={progress?.totalBytes ?? undefined}
                    value={progress?.totalBytes ? progress.bytes : undefined}
                  />
                  <p>
                    {progress
                      ? `${formatSize(progress.bytes)}${progress.totalBytes ? ` of ${formatSize(progress.totalBytes)}` : ''}`
                      : 'Connecting to the model host…'}
                  </p>
                </div>
              )}
            </form>
          )}
      </GlassPanel>
    </div>
  );
}
