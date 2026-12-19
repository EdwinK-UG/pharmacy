import {
  createDeepSeekProvider,
  parseDeepSeekReasoning,
  type DeepSeekReasoning,
} from './deepseek-provider.js';
import {
  createGeminiProvider,
  parseGeminiThinkingLevel,
  type GeminiThinkingLevel,
} from './gemini-provider.js';
import type { VisionProvider } from './provider.js';

/**
 * The model services that read photos, for BOTH readers: DawaTill's licensed Worker (index.ts) and
 * the standalone Invoice Reader's free cloud reader (free-reader/). One place builds them, so both
 * call Google and DeepSeek the same way, with the same models and the same thinking settings.
 */
export const CLOUD_PROVIDERS = ['gemini', 'deepseek'] as const;
export type CloudProviderId = (typeof CLOUD_PROVIDERS)[number];

export const isCloudProviderId = (v: unknown): v is CloudProviderId =>
  typeof v === 'string' && (CLOUD_PROVIDERS as readonly string[]).includes(v);

/** A provider id from a setting or a form field (any case, spaces ignored); undefined if unknown. */
export function parseCloudProviderId(v: string | null | undefined): CloudProviderId | undefined {
  const id = v?.trim().toLowerCase();
  return isCloudProviderId(id) ? id : undefined;
}

export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-flash';

/** The settings every reader reads from its environment to build the providers. */
export interface ProviderEnv {
  /** SECRET. Turns Gemini on. Read only to build the provider (and as a hashing key, free reader). */
  GEMINI_API_KEY?: string;
  /** SECRET. Turns DeepSeek on. Read only to build the provider. */
  DEEPSEEK_API_KEY?: string;
  /** The Gemini model (default DEFAULT_GEMINI_MODEL). */
  GEMINI_MODEL?: string;
  /** The DeepSeek model (default DEFAULT_DEEPSEEK_MODEL). */
  DEEPSEEK_MODEL?: string;
  /** MINIMAL, LOW (the default), MEDIUM or HIGH, or "default" to leave it to the model. */
  GEMINI_THINKING_LEVEL?: string;
  /** none (the default: thinking off), low, high, max, or "default" to leave it to DeepSeek. */
  DEEPSEEK_REASONING?: string;
}

/**
 * LOW unless set: reading a table off a photo needs little reasoning, and a long think made a
 * one-page read run out of time or out of output tokens. "default" leaves it to the model.
 */
export const DEFAULT_GEMINI_THINKING: GeminiThinkingLevel = 'LOW';

export function geminiThinkingLevel(env: ProviderEnv): GeminiThinkingLevel | undefined {
  const text = env.GEMINI_THINKING_LEVEL?.trim();
  if (!text) return DEFAULT_GEMINI_THINKING;
  if (text.toLowerCase() === 'default') return undefined;
  return parseGeminiThinkingLevel(text) ?? DEFAULT_GEMINI_THINKING;
}

/**
 * DeepSeek thinks hard unless told not to. "none" unless set: reading a table off a clear photo
 * needs no long think. "default" leaves it to the service.
 */
export const DEFAULT_DEEPSEEK_REASONING: DeepSeekReasoning = 'none';

export function deepSeekReasoning(env: ProviderEnv): DeepSeekReasoning | undefined {
  const text = env.DEEPSEEK_REASONING?.trim();
  if (!text) return DEFAULT_DEEPSEEK_REASONING;
  if (text.toLowerCase() === 'default') return undefined;
  return parseDeepSeekReasoning(text) ?? DEFAULT_DEEPSEEK_REASONING;
}

/** The model each provider uses. */
export function providerModels(env: ProviderEnv): Record<CloudProviderId, string> {
  return {
    gemini: env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL,
    deepseek: env.DEEPSEEK_MODEL?.trim() || DEFAULT_DEEPSEEK_MODEL,
  };
}

/** The thinking setting of a provider, for the log ("default" when left to the service). */
export function thinkingOf(env: ProviderEnv, id: CloudProviderId): string {
  return (id === 'gemini' ? geminiThinkingLevel(env) : deepSeekReasoning(env)) ?? 'default';
}

/** The providers whose key is set, in CLOUD_PROVIDERS order. */
export function providersWithKeys(env: ProviderEnv): CloudProviderId[] {
  const keys: Record<CloudProviderId, string | undefined> = {
    gemini: env.GEMINI_API_KEY,
    deepseek: env.DEEPSEEK_API_KEY,
  };
  return CLOUD_PROVIDERS.filter((id) => Boolean(keys[id]?.trim()));
}

/** Every provider whose key is set, built. A provider without its key is simply absent. */
export function buildProviders(env: ProviderEnv): Partial<Record<CloudProviderId, VisionProvider>> {
  const gemini = env.GEMINI_API_KEY?.trim();
  const deepseek = env.DEEPSEEK_API_KEY?.trim();
  return {
    ...(gemini
      ? { gemini: createGeminiProvider(gemini, { thinkingLevel: geminiThinkingLevel(env) }) }
      : {}),
    ...(deepseek
      ? { deepseek: createDeepSeekProvider(deepseek, { reasoning: deepSeekReasoning(env) }) }
      : {}),
  };
}

/** The vendor's name, for messages and the log. */
export const VENDOR: Record<CloudProviderId, string> = { gemini: 'Google', deepseek: 'DeepSeek' };
