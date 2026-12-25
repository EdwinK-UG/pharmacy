import { isAndroidShell } from '../android-shell.js';
import { flushDeviceSecrets } from '../sync/device-secrets.js';
import { useState } from 'react';
import { Button, Input } from '../ui/components.js';
import { consumePastedJoinLink } from './sync-key.js';

/**
 * Opened from an "add a device" link that lost its secret part on the way (joinLinkIncomplete).
 * Shown before anything opens: nothing is set up on this device until the person scans again,
 * pastes the whole link, or chooses to use the device on its own.
 */
export function IncompleteJoinLink() {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  return (
    <div className="ds-fullscreen" data-testid="join-link-incomplete">
      <div className="ds-card mx-auto max-w-md space-y-3 p-6 text-sm text-fg-2">
        <h2 className="text-lg font-semibold text-fg-1">This link is incomplete</h2>
        <p>
          Part of the pharmacy&rsquo;s code was lost on the way. Scan the code again, or on the
          other device press <strong>Cannot scan? Show the link</strong> and paste the whole link
          here.
        </p>
        <Input
          data-testid="join-link-paste"
          aria-label="The whole link"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setError('');
          }}
          autoComplete="off"
          spellCheck={false}
        />
        {error && (
          <p role="alert" className="text-red-700">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            data-testid="join-link-paste-go"
            disabled={text.trim() === ''}
            onClick={() => {
              const result = consumePastedJoinLink(text);
              if (result === 'accepted') {
                if (isAndroidShell()) {
                  void flushDeviceSecrets().then(
                    () => window.location.replace('/'),
                    () => setError('Could not save the join code securely.'),
                  );
                } else window.location.replace('/');
              } else if (result === 'different_pharmacy') {
                setError('That code is for another pharmacy. Nothing was changed.');
              } else {
                setError('That is not a complete link. Copy the whole link and try again.');
              }
            }}
          >
            Join
          </Button>
          <Button
            variant="ghost"
            data-testid="join-link-alone"
            onClick={() => window.location.replace('/')}
          >
            Use this device on its own
          </Button>
        </div>
      </div>
    </div>
  );
}
