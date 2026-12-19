// Staging-only route for Voice sale cloud speech (ADR-038 §2.3). Bindings are set on the Pages
// project's preview environment: AI (Workers AI), USAGE (KV) and the licence variables. With
// CLOUD_SPEECH unset or not "on" (production), it answers 503 and never calls the model.
import { handleSpeech, type SpeechEnv } from '../apps/cloud-reader/src/speech.ts';

export const onRequest = ({ request, env }: { request: Request; env: SpeechEnv }) =>
  handleSpeech(request, env);
