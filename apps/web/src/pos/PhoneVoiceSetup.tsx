import { useEffect, useRef, useState } from 'react';
import { Banner, Button, Modal } from '../ui/components.js';
import { checkPhoneVoice, setPhoneVoice } from './phone-voice.js';

/**
 * The owner's switch for Voice sale on this phone. Turning it on first runs the engine once, so a
 * phone that is too small or too slow says so here and not in front of a customer.
 */
export function PhoneVoiceSetup({
  on,
  onChange,
  onClose,
}: {
  on: boolean;
  onChange: (on: boolean) => void;
  onClose: () => void;
}) {
  const [checking, setChecking] = useState(false);
  const [seconds, setSeconds] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const turnOn = async () => {
    setChecking(true);
    setProblem(null);
    try {
      const result = await checkPhoneVoice(() => open.current);
      if (!open.current) return;
      setPhoneVoice(true);
      setSeconds(result.seconds);
      onChange(true);
    } catch (err) {
      if (open.current) setProblem(err instanceof Error ? err.message : String(err));
    } finally {
      if (open.current) setChecking(false);
    }
  };
  const turnOff = () => {
    setPhoneVoice(false);
    setSeconds(null);
    onChange(false);
  };
  return (
    <Modal label="Voice sale on this phone" size="sm" data-testid="phone-voice-setup">
      <div className="space-y-4">
        <h3 className="text-xl font-bold">Voice sale on this phone</h3>
        <p className="text-sm text-fg-2">
          Speak an order, then check every line before it goes to the cart. It works offline.
          Recordings are not kept and never leave this phone.
        </p>
        {problem && (
          <Banner tone="low" role="alert" data-testid="phone-voice-problem">
            {problem}
          </Banner>
        )}
        <p role="status" data-testid="phone-voice-status" className="text-sm font-medium">
          {checking
            ? 'Checking this phone. This can take a minute…'
            : on
              ? seconds === null
                ? 'Voice sale is on.'
                : `Voice sale is on. A short order takes about ${String(seconds)} ${seconds === 1 ? 'second' : 'seconds'} or more to read on this phone.`
              : 'Voice sale is off.'}
        </p>
        <div className="flex flex-wrap gap-2">
          {on ? (
            <Button variant="secondary" onClick={turnOff} data-testid="phone-voice-off">
              Turn off
            </Button>
          ) : (
            <Button disabled={checking} onClick={() => void turnOn()} data-testid="phone-voice-on">
              Turn on
            </Button>
          )}
          <Button variant="ghost" onClick={onClose} data-testid="phone-voice-close">
            Close
          </Button>
        </div>
      </div>
    </Modal>
  );
}
