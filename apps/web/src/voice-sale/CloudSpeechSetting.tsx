import { useEffect, useState } from 'react';
import { CLOUD_SPEECH_EVENT, cloudSpeechChosen, setCloudSpeechChosen } from './cloud-speech.js';

/** Owner screen: send recordings to Cloudflare to be turned into text (off by default). */
export function CloudSpeechSetting() {
  const [on, setOn] = useState(cloudSpeechChosen);

  useEffect(() => {
    const refresh = () => setOn(cloudSpeechChosen());
    window.addEventListener(CLOUD_SPEECH_EVENT, refresh);
    return () => window.removeEventListener(CLOUD_SPEECH_EVENT, refresh);
  }, []);

  return (
    <div className="space-y-2 border-t border-slate-200 pt-3" data-testid="voice-sale-cloud-speech">
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-1"
          checked={on}
          onChange={(event) => setCloudSpeechChosen(event.target.checked)}
          data-testid="voice-sale-cloud-speech-toggle"
        />
        <span>
          <span className="font-medium">Cloud speech (Cloudflare) on this computer</span>
          <span className="block text-fg-2">
            Each recording goes to Cloudflare&apos;s Whisper large v3 turbo after you stop talking.
            Needs internet. DawaTill doesn&apos;t keep the recording or the text. Up to 200 minutes
            of speech a day per pharmacy; past that, or offline, this computer hears the order
            instead.
          </span>
        </span>
      </label>
    </div>
  );
}
