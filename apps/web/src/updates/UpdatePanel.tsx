import { useCallback, useEffect, useRef, useState } from 'react';
import { backupToFile, hasBackupKeys } from '../backup/actions.js';
import { Button } from '../ui/components.js';
import { desktopUpdateApi, updateErrorText, type UpdateCheck, type UpdateProgress } from './api.js';
import { progressText, tidyNotes, updateNow } from './flow.js';
import {
  notifyEnabled,
  setAvailableVersion,
  setNotifyEnabled,
  useAvailableVersion,
} from './notice.js';

type Stage =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'uptodate' }
  | { kind: 'found'; found: UpdateCheck }
  | { kind: 'backing-up' }
  | { kind: 'updating'; progress: UpdateProgress | null }
  | { kind: 'error'; message: string };

/**
 * "Updates" on the Licence page (whoever may run backups: the owner by default; desktop app only). It shows the
 * version in use, looks for a newer one on request, shows what changed, and installs it only when
 * the owner presses "Update now": a backup is made first, and if that fails nothing is changed.
 * Never automatic. The screen tells the owner not to sell while it installs.
 */
export function UpdatePanel() {
  const api = useRef(desktopUpdateApi()).current;
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [version, setVersion] = useState<string>('');
  const [stage, setStage] = useState<Stage>({ kind: 'idle' });
  const [confirming, setConfirming] = useState(false);
  const [notify, setNotify] = useState(notifyEnabled());

  useEffect(() => {
    let alive = true;
    void api?.status().then((s) => {
      if (!alive) return;
      setConfigured(s?.configured ?? false);
      setVersion(s?.currentVersion ?? '');
    });
    return () => {
      alive = false;
    };
  }, [api]);

  // While the update downloads, follow its progress; a failure puts the screen back to normal.
  const updating = stage.kind === 'updating';
  useEffect(() => {
    if (!updating || !api) return;
    const timer = window.setInterval(() => {
      void api
        .progress()
        .then((p) => {
          if (p.phase === 'failed') {
            setStage({ kind: 'error', message: p.error ?? updateErrorText(null) });
          } else {
            setStage({ kind: 'updating', progress: p });
          }
        })
        .catch(() => undefined); // The app may be closing to install: nothing to show.
    }, 700);
    return () => window.clearInterval(timer);
  }, [updating, api]);

  const check = useCallback(async () => {
    if (!api) return;
    setConfirming(false);
    setStage({ kind: 'checking' });
    try {
      const found = await api.check();
      setAvailableVersion(found.available ? found.version : null);
      setStage(found.available ? { kind: 'found', found } : { kind: 'uptodate' });
    } catch (err) {
      setStage({ kind: 'error', message: updateErrorText(err) });
    }
  }, [api]);

  const start = useCallback(async () => {
    if (!api) return;
    setConfirming(false);
    setStage({ kind: 'backing-up' });
    const result = await updateNow({ hasBackupKeys, backup: backupToFile, api });
    setStage(
      result.ok ? { kind: 'updating', progress: null } : { kind: 'error', message: result.message },
    );
  }, [api]);

  // Coming from the header button ("New version ... is ready"): show the details at once.
  const known = useAvailableVersion();
  const autoChecked = useRef(false);
  useEffect(() => {
    if (configured && known && !autoChecked.current) {
      autoChecked.current = true;
      void check();
    }
  }, [configured, known, check]);

  if (!api || configured === null) return null;

  const busy =
    stage.kind === 'checking' || stage.kind === 'backing-up' || stage.kind === 'updating';
  return (
    <div data-testid="update-panel" className="space-y-3 border-t border-slate-100 pt-4">
      <h3 className="text-sm font-semibold">Updates</h3>
      <p className="text-sm text-slate-600">
        You are using version <span data-testid="update-current-version">{version}</span>.
      </p>
      {!configured ? (
        <p data-testid="update-not-set-up" className="text-sm text-slate-500">
          Updates from inside the app are not set up in this copy. Ask your DawaTill contact for the
          latest installer.
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void check()}
              data-testid="update-check"
            >
              {stage.kind === 'checking' ? 'Checking...' : 'Check for updates'}
            </Button>
          </div>
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input
              type="checkbox"
              data-testid="update-notify"
              checked={notify}
              onChange={(e) => {
                setNotify(e.target.checked);
                setNotifyEnabled(e.target.checked);
              }}
            />
            Tell me when an update is available (checked quietly when the computer is online)
          </label>
          {stage.kind === 'uptodate' && (
            <p
              data-testid="update-uptodate"
              className="rounded-lg bg-teal-50 px-3 py-2 text-sm text-teal-900"
            >
              You have the latest version.
            </p>
          )}
          {stage.kind === 'found' && (
            <div
              data-testid="update-found"
              className="space-y-2 rounded-lg bg-amber-50 px-3 py-3 text-sm text-amber-950"
            >
              <p className="font-semibold">
                Version <span data-testid="update-new-version">{stage.found.version}</span> is ready
                (you have {stage.found.currentVersion}).
              </p>
              {tidyNotes(stage.found.notes) !== '' && (
                <div>
                  <p className="font-medium">What is new</p>
                  <p data-testid="update-notes" className="whitespace-pre-line">
                    {tidyNotes(stage.found.notes)}
                  </p>
                </div>
              )}
              <p>
                The update is about 35 MB, so it can take a few minutes on a slow internet line.
                When it is ready the app closes and opens again by itself, so please finish any sale
                first and do not sell until it has restarted. Your sales, stock, licence and
                settings are kept. A backup is made first.
              </p>
              {!confirming ? (
                <Button
                  variant="warm"
                  size="sm"
                  onClick={() => setConfirming(true)}
                  data-testid="update-now"
                >
                  Update now
                </Button>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">Make a backup and update now?</span>
                  <Button
                    variant="warm"
                    size="sm"
                    onClick={() => void start()}
                    data-testid="update-confirm"
                  >
                    Yes, back up and update
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setConfirming(false)}
                    data-testid="update-cancel"
                  >
                    Not now
                  </Button>
                </div>
              )}
            </div>
          )}
          {stage.kind === 'backing-up' && (
            <p data-testid="update-backing-up" className="text-sm text-slate-700">
              Making a backup first...
            </p>
          )}
          {stage.kind === 'updating' && (
            <p data-testid="update-progress" className="text-sm text-slate-700">
              {stage.progress?.phase === 'installing'
                ? 'Installing. The app will close and open again by itself. Please do not sell until it is back.'
                : `${progressText(stage.progress?.downloaded ?? 0, stage.progress?.total ?? null)}. The app will close by itself when it is ready: please do not start a sale.`}
            </p>
          )}
          {stage.kind === 'error' && (
            <p
              role="alert"
              data-testid="update-error"
              className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800"
            >
              {stage.message}
            </p>
          )}
        </>
      )}
    </div>
  );
}
