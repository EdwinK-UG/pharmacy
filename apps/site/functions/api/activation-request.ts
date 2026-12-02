import { defaultDeps, handleActivationRequest } from '../_lib/handler.js';
import type { Env } from '../_lib/types.js';

/** Cloudflare Pages Function: POST /api/activation-request (apps/site/README in docs/hosting/CLOUDFLARE.md). */
interface Context {
  request: Request;
  env: Env;
  waitUntil: (p: Promise<unknown>) => void;
}

export const onRequest = (ctx: Context): Promise<Response> =>
  handleActivationRequest(
    ctx.request,
    ctx.env,
    defaultDeps((p) => ctx.waitUntil(p)),
  );
