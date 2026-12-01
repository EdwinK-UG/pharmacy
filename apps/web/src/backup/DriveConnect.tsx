import { useState } from 'react';
import { beginGoogleAuth, finishGoogleAuth, type PendingAuth } from './driveAuth.js';
import { copyText, openExternalUrl } from './openExternal.js';
import { describeBackupError } from './wording.js';

/**
 * Connect a Google account for Drive backup. The app asks Google only for access to the files it
 * creates itself (`drive.file`). The owner approves in their browser, then pastes the address the
 * browser ends up on (it shows an error page, which is expected: the code is in the address).
 */
export function DriveConnect({
  initialClientId,
  onConnected,
}: {
  initialClientId: string;
  onConnected: () => void;
}) {
  const [clientId, setClientId] = useState(initialClientId);
  const [secret, setSecret] = useState('');
  const [auth, setAuth] = useState<{ url: string; pending: PendingAuth } | null>(null);
  const [pasted, setPasted] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<'yes' | 'no' | null>(null);
  const field = 'w-full rounded-lg border border-slate-300 px-3 py-2 text-sm';

  const start = async () => {
    setError(null);
    try {
      const a = await beginGoogleAuth(clientId, secret);
      setAuth(a);
      setCopied(null);
      try {
        await openExternalUrl(a.url);
      } catch {
        // The browser could not be opened: the link stays on screen to copy or open by hand.
      }
    } catch (err) {
      setError(describeBackupError(err));
    }
  };

  const finish = async () => {
    if (!auth) return;
    setBusy(true);
    setError(null);
    try {
      await finishGoogleAuth(auth.pending, pasted);
      setAuth(null);
      setPasted('');
      onConnected();
    } catch (err) {
      setError(describeBackupError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2" data-testid="drive-connect">
      <label className="block text-sm">
        Google OAuth client ID
        <input
          data-testid="drive-client-id"
          value={clientId}
          onChange={(e) => setClientId(e.target.value)}
          placeholder="xxxxxxxx.apps.googleusercontent.com"
          className={field}
        />
      </label>
      <label className="block text-sm">
        Client secret (only if Google gave your client one)
        <input
          data-testid="drive-client-secret"
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          className={field}
        />
      </label>
      {!auth ? (
        <button
          type="button"
          data-testid="drive-connect-start"
          disabled={clientId.trim() === ''}
          onClick={() => void start()}
          className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
        >
          Open Google to approve
        </button>
      ) : (
        <div className="space-y-2">
          <p className="text-sm text-slate-700">
            1. Approve in the Google page that opened (
            <button
              type="button"
              data-testid="drive-auth-link"
              onClick={() => void openExternalUrl(auth.url).catch(() => undefined)}
              className="text-teal-700 underline"
            >
              open it again
            </button>
            , or copy the link and open it in any browser, on this PC or another). 2. Your browser
            then shows a &ldquo;can&rsquo;t reach this page&rdquo; error: that is expected. Copy the
            whole address from the address bar and paste it here.
          </p>
          <div className="flex items-center gap-2">
            <input
              data-testid="drive-auth-url"
              readOnly
              value={auth.url}
              onFocus={(e) => e.currentTarget.select()}
              className={`${field} font-mono text-xs`}
              aria-label="Google sign-in link"
            />
            <button
              type="button"
              data-testid="drive-auth-copy"
              onClick={() => void copyText(auth.url).then((ok) => setCopied(ok ? 'yes' : 'no'))}
              className="shrink-0 rounded-lg border border-slate-300 px-3 py-2 text-sm font-medium"
            >
              Copy link
            </button>
          </div>
          {copied && (
            <p data-testid="drive-auth-copied" className="text-xs text-slate-600">
              {copied === 'yes'
                ? 'Link copied.'
                : 'Could not copy: select the link above and copy it by hand.'}
            </p>
          )}
          <textarea
            data-testid="drive-auth-paste"
            value={pasted}
            onChange={(e) => setPasted(e.target.value)}
            rows={3}
            className={`${field} font-mono text-xs`}
          />
          <button
            type="button"
            data-testid="drive-connect-finish"
            disabled={busy || pasted.trim() === ''}
            onClick={() => void finish()}
            className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
          >
            {busy ? 'Connecting…' : 'Finish connecting'}
          </button>
        </div>
      )}
      {error && (
        <p
          role="alert"
          data-testid="drive-error"
          className="rounded bg-red-50 px-2 py-1 text-sm text-red-700"
        >
          {error}
        </p>
      )}
    </div>
  );
}
