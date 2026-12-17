import { describe, expect, it } from 'vitest';
import { createAnthropicProvider, extractJsonObject } from './provider.js';

function mockFetch(responder: (body: Record<string, unknown>, headers: Headers) => Response) {
  const seen: { body: Record<string, unknown>; headers: Headers; url: string }[] = [];
  const f = ((input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    seen.push({ body, headers, url: String(input) });
    return Promise.resolve(responder(body, headers));
  }) as typeof fetch;
  return { f, seen };
}

const messageJson = (over: Record<string, unknown> = {}) =>
  new Response(
    JSON.stringify({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-5-5',
      content: [{ type: 'text', text: '{"batch":"X1"}' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 },
      ...over,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );

const REQ = {
  model: 'claude-haiku-5-5',
  prompt: 'PROMPT',
  imageBase64: 'QUJD',
  maxTokens: 300,
  timeoutMs: 5000,
};

describe('Anthropic provider (mocked; CI never calls the real API)', () => {
  it('sends the rules as a system prompt, outside the user turn that holds the photo', async () => {
    const { f, seen } = mockFetch(() => messageJson());
    await createAnthropicProvider('test-key', f).read({ ...REQ, system: 'RULES' });
    const body = seen[0]?.body as Record<string, unknown>;
    expect(body.system).toBe('RULES');
    const turn = JSON.stringify((body.messages as unknown[])[0]);
    expect(turn).not.toContain('RULES');
    const plain = mockFetch(() => messageJson());
    await createAnthropicProvider('test-key', plain.f).read(REQ);
    expect(plain.seen[0]?.body).not.toHaveProperty('system');
  });

  it('sends a base64 JPEG + the prompt, effort low, no temperature', async () => {
    const { f, seen } = mockFetch(() => messageJson());
    const r = await createAnthropicProvider('test-key', f).read(REQ);
    expect(r).toMatchObject({ ok: true, text: '{"batch":"X1"}' });
    const sent = seen[0];
    expect(sent?.url).toContain('/v1/messages');
    expect(sent?.headers.get('authorization') ?? sent?.headers.get('x-api-key')).toContain(
      'test-key',
    );
    const body = sent?.body as Record<string, unknown>;
    expect(body.model).toBe('claude-haiku-5-5');
    expect(body.output_config).toEqual({ effort: 'low' });
    expect(body).not.toHaveProperty('temperature');
    const content = ((body.messages as { content: unknown[] }[])[0] as { content: unknown[] })
      .content;
    expect(content[0]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' },
    });
    expect(content[1]).toEqual({ type: 'text', text: 'PROMPT' });
  });

  it('sends thinking disabled only when asked (the pack call)', async () => {
    const on = mockFetch(() => messageJson());
    await createAnthropicProvider('k', on.f).read({ ...REQ, disableThinking: true });
    expect(on.seen[0]?.body.thinking).toEqual({ type: 'disabled' });
    const off = mockFetch(() => messageJson());
    await createAnthropicProvider('k', off.f).read(REQ);
    expect(off.seen[0]?.body).not.toHaveProperty('thinking');
  });

  it('maps stop_reason refusal and max_tokens', async () => {
    const refusal = mockFetch(() => messageJson({ stop_reason: 'refusal', content: [] }));
    expect(await createAnthropicProvider('k', refusal.f).read(REQ)).toMatchObject({
      ok: false,
      kind: 'refusal',
    });
    const cut = mockFetch(() => messageJson({ stop_reason: 'max_tokens' }));
    expect(await createAnthropicProvider('k', cut.f).read(REQ)).toMatchObject({
      ok: false,
      kind: 'error',
      reason: 'max_tokens',
    });
  });

  it('names why a read failed, for the log', async () => {
    const refusal = mockFetch(() => messageJson({ stop_reason: 'refusal', content: [] }));
    expect(await createAnthropicProvider('k', refusal.f).read(REQ)).toMatchObject({
      reason: 'refusal',
    });
    const empty = mockFetch(() => messageJson({ content: [{ type: 'text', text: '  ' }] }));
    expect(await createAnthropicProvider('k', empty.f).read(REQ)).toMatchObject({
      ok: false,
      kind: 'error',
      reason: 'no_text',
    });
    const busy = mockFetch(
      () =>
        new Response(
          JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }),
          { status: 529, headers: { 'content-type': 'application/json' } },
        ),
    );
    expect(await createAnthropicProvider('k', busy.f).read(REQ)).toMatchObject({
      ok: false,
      kind: 'error',
      reason: 'api_status',
      status: 529,
    });
    const down = (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch;
    expect(await createAnthropicProvider('k', down).read(REQ)).toMatchObject({
      ok: false,
      kind: 'error',
      reason: 'unreachable',
    });
  });

  it('an API error never leaks the provider text', async () => {
    const { f } = mockFetch(
      () =>
        new Response(
          JSON.stringify({
            type: 'error',
            error: { type: 'authentication_error', message: 'invalid x-api-key sk-ant-SECRETTAIL' },
          }),
          {
            status: 401,
            headers: { 'content-type': 'application/json' },
          },
        ),
    );
    const r = await createAnthropicProvider('k', f).read(REQ);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('SECRETTAIL');
  });
});

describe('extractJsonObject', () => {
  it('finds the object in a code fence and rejects non-objects', () => {
    expect(extractJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJsonObject('[1,2]')).toBeNull();
    expect(extractJsonObject('no json')).toBeNull();
    expect(extractJsonObject('{bad')).toBeNull();
  });
});
