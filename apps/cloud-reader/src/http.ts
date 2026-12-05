export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, GET, PUT, OPTIONS',
  'access-control-allow-headers':
    'content-type, x-dawa-device, x-dawa-link-token, x-dawa-item, x-dawa-link-join, x-dawa-licence, x-dawa-kid',
  'access-control-max-age': '86400',
  // Tills date removal notices and key handoffs by the relay's clock (ADR-026).
  'access-control-expose-headers': 'date',
} as const;

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...CORS,
    },
  });
}
