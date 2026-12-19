import manifest from '../../apps/web/src/voice-sale/whisper-files.json' with { type: 'json' };

// Same-origin, read-only Pages route. Never forward request headers, cookies, query or body.
export async function onRequest({ request }) {
  const url = new URL(request.url);
  const prefix = `/whisper-model/${manifest.revision}/`;
  const file = url.pathname.slice(prefix.length);
  if (
    request.method !== 'GET' ||
    url.search ||
    !url.pathname.startsWith(prefix) ||
    !Object.hasOwn(manifest.files, file)
  )
    return new Response(null, { status: 404 });

  const upstream = await fetch(
    `https://huggingface.co/Xenova/whisper-medium.en/resolve/${manifest.revision}/${file}`,
    { redirect: 'follow' },
  );
  if (upstream.status !== 200) return new Response(null, { status: 502 });
  return new Response(upstream.body, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
