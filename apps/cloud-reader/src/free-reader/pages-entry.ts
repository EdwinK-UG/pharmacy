import { createDeepSeekProvider } from '../deepseek-provider.js';
import { createGeminiProvider } from '../gemini-provider.js';
import {
  freeReaderDeepSeekReasoning,
  freeReaderThinkingLevel,
  handleFreeReader,
  type FreeReaderEnv,
} from './handler.js';

/**
 * The Invoice Reader site's `_worker.js` (Cloudflare Pages, advanced mode). The build of
 * apps/invoice-reader bundles this file into its dist folder (scripts/build-pages-worker.mjs), with
 * a `_routes.json` that sends only /api/cloud-read/* here: every other file is served by Pages as
 * before, without running this code.
 */
interface PagesEnv extends FreeReaderEnv {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

export default {
  async fetch(request: Request, env: PagesEnv): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/cloud-read/')) return env.ASSETS.fetch(request);
    try {
      return await handleFreeReader(request, env, {
        providers: {
          ...(env.GEMINI_API_KEY
            ? {
                gemini: createGeminiProvider(env.GEMINI_API_KEY, {
                  thinkingLevel: freeReaderThinkingLevel(env),
                }),
              }
            : {}),
          ...(env.DEEPSEEK_API_KEY
            ? {
                deepseek: createDeepSeekProvider(env.DEEPSEEK_API_KEY, {
                  reasoning: freeReaderDeepSeekReasoning(env),
                }),
              }
            : {}),
        },
        now: () => Date.now(),
        log: (entry) => console.log(JSON.stringify(entry)),
      });
    } catch (err) {
      // The error's class name only, never its message.
      console.log(
        JSON.stringify({
          route: 'free-invoice',
          status: 500,
          outcome: 'unhandled',
          error: err instanceof Error ? err.name : typeof err,
        }),
      );
      return new Response(
        JSON.stringify({
          error: { code: 'server', message: 'The cloud reader failed. Read on this device.' },
        }),
        {
          status: 500,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          },
        },
      );
    }
  },
};
