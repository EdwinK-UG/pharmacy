import { installPackEvalHook } from './eval-hook.js';

// Entry of the evaluation page only (apps/web/pack-eval.html). It is not part of the app bundle.
installPackEvalHook();
(window as unknown as { __DAWA_PACK_EVAL_READY__?: boolean }).__DAWA_PACK_EVAL_READY__ = true;
