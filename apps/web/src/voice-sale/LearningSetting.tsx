import { useEffect, useState } from 'react';
import { Button } from '../ui/components.js';
import { VOICE_LEARNING_EVENT, clearVoiceLearning, hasVoiceLearning } from './learning.js';

/** Owner screen: what Voice sale learned on this computer, and a way to forget it. */
export function LearningSetting() {
  const [learned, setLearned] = useState(hasVoiceLearning);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    const refresh = () => setLearned(hasVoiceLearning());
    window.addEventListener(VOICE_LEARNING_EVENT, refresh);
    return () => window.removeEventListener(VOICE_LEARNING_EVENT, refresh);
  }, []);

  return (
    <div className="space-y-2 border-t border-slate-200 pt-3" data-testid="voice-sale-learning">
      <p>
        Voice sale learns on this computer from what staff confirm: which medicine a misheard name
        meant, and whether a bare count like “two Panadol” means tablets or strips. It keeps only
        medicine names, product choices and units, never recordings, whole orders or patient
        details.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="secondary"
          disabled={!learned}
          onClick={() => {
            clearVoiceLearning();
            setMessage('Voice sale forgot what it learned on this computer.');
          }}
          data-testid="voice-sale-learning-clear"
        >
          Clear what voice sale has learned
        </Button>
        {!learned && !message && <span className="text-fg-2">Nothing learned yet.</span>}
      </div>
      {message && (
        <p role="status" data-testid="voice-sale-learning-msg">
          {message}
        </p>
      )}
    </div>
  );
}
