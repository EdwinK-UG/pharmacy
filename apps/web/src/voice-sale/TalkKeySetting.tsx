import { useEffect, useState } from 'react';
import { Button } from '../ui/components.js';
import {
  DEFAULT_TALK_KEY,
  TALK_KEY_EVENT,
  readTalkKey,
  saveTalkKey,
  talkKeyLabel,
} from './talk-key.js';

/** Owner screen: choose the key that starts and stops listening on this computer. */
export function TalkKeySetting() {
  const [key, setKey] = useState(readTalkKey);
  const [waiting, setWaiting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    const refresh = () => setKey(readTalkKey());
    window.addEventListener(TALK_KEY_EVENT, refresh);
    return () => window.removeEventListener(TALK_KEY_EVENT, refresh);
  }, []);

  useEffect(() => {
    if (!waiting) return;
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      setWaiting(false);
      const problem = saveTalkKey(event.key);
      setMessage(problem ?? `Talk button set to ${talkKeyLabel(event.key)}.`);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [waiting]);

  return (
    <div className="space-y-2 border-t border-slate-200 pt-3" data-testid="voice-sale-talk-key">
      <p>
        Talk button on this computer: <strong>{talkKeyLabel(key)}</strong>. Press it once to start
        listening and again to stop, or hold it while you speak. The on-screen button works the same
        way.
      </p>
      <p className="text-fg-2">
        A foot pedal, presenter clicker or headset button works if it sends a key press. Mute
        buttons on microphones can’t be used, because they don’t tell the computer anything.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          onClick={() => {
            setMessage(null);
            setWaiting(true);
          }}
          disabled={waiting}
          data-testid="voice-sale-talk-key-set"
        >
          {waiting ? 'Press the key or button now…' : 'Set talk button'}
        </Button>
        {key !== DEFAULT_TALK_KEY && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              saveTalkKey(DEFAULT_TALK_KEY);
              setMessage(`Talk button set back to ${DEFAULT_TALK_KEY}.`);
            }}
            data-testid="voice-sale-talk-key-reset"
          >
            Use {DEFAULT_TALK_KEY}
          </Button>
        )}
      </div>
      {message && (
        <p role="status" data-testid="voice-sale-talk-key-msg">
          {message}
        </p>
      )}
    </div>
  );
}
