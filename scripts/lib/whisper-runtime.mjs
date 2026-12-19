import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { onRequest } from '../../functions/whisper-model/[[path]].js';

// Like the OpenCV build, replace Emscripten's string-generated method caller
// with an ordinary closure. Fail closed if an upgrade changes the pinned glue.
function withoutEval(source) {
  if (
    createHash('sha256').update(source).digest('hex') !==
    '6b37a3974dbd96a752fdc1805e1bdc2dca3ead7e380703c092240c2352c71dbf'
  ) {
    throw new Error('Review WebGPU runtime glue for compatibility with the app CSP');
  }
  const start = source.indexOf('function Fb(a,b,c){var [d,...e]=Oe');
  const end = source.indexOf('function Hb(', start);
  if (start < 0 || end < 0) throw new Error('Missing WebGPU method caller');
  return (
    source.slice(0, start) +
    `
    function Fb(count, types, kind) {
      const [result, ...args] = Oe(count, types >>> 0);
      function call(handle, name, destructors, ptr) {
        const values = args.map((type, i) => type.j(ptr + i * 8));
        let value;
        switch (kind) {
          case 0: value = R(handle)(...values); break;
          case 1: value = R(handle)[Re(name)](...values); break;
          case 2: value = Reflect.construct(R(handle), values); break;
          case 3: value = values.at(-1); break;
          default: throw new Error('Unsupported WebGPU call');
        }
        if (!result.S) return Pe(result.l.bind(result), destructors, value);
      }
      return Ne(call);
    }
  ` +
    source.slice(end)
  );
}

// Use the exact WebGPU runtime pinned by Transformers. The OCR CPU runtime stays separate.
// Use the JSPI build for Chrome, which fits the Pages 25 MiB asset limit.
export function whisperRuntime() {
  const web = createRequire(new URL('../../apps/web/package.json', import.meta.url));
  const ort = dirname(
    createRequire(web.resolve('@huggingface/transformers')).resolve('onnxruntime-web'),
  );
  const base = join(ort, 'ort-wasm-simd-threaded.jspi');
  const glue = withoutEval(readFileSync(base + '.mjs', 'utf8'));
  const wasm = readFileSync(base + '.wasm');
  const version = createHash('sha256').update(glue).update(wasm).digest('hex').slice(0, 16);
  const prefix = `assets/whisper-gpu-${version}`;
  const gpu = join(ort, 'ort.jspi.min.mjs');
  return {
    name: 'dawa-whisper-runtime',
    config() {
      return {
        define: { __WHISPER_RUNTIME__: JSON.stringify('/' + prefix) },
        resolve: {
          alias: [
            { find: /^onnxruntime-web\/webgpu$/, replacement: gpu },
            // Transformers imports Tensor from common. Use the same class as the GPU backend.
            { find: /^onnxruntime-common$/, replacement: gpu },
          ],
        },
      };
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: prefix + '.mjs', source: glue });
      this.emitFile({ type: 'asset', fileName: prefix + '.wasm', source: wasm });
    },
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url === '/' + prefix + '.wasm') {
          res.setHeader('Content-Type', 'application/wasm');
          return res.end(wasm);
        }
        if (req.url === '/' + prefix + '.mjs') {
          res.setHeader('Content-Type', 'text/javascript');
          return res.end(glue);
        }
        if (!req.url?.startsWith('/whisper-model/')) return next();
        try {
          const request = new Request('http://localhost' + req.url, { method: req.method });
          const response = await onRequest({ request });
          res.writeHead(response.status, Object.fromEntries(response.headers));
          if (response.body)
            Readable.fromWeb(response.body)
              .on('error', () => res.destroy())
              .pipe(res);
          else res.end();
        } catch (error) {
          next(error);
        }
      });
    },
  };
}
