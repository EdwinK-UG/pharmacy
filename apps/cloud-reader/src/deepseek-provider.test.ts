import { describe, expect, it } from 'vitest';
import {
  buildDeepSeekBody,
  cleanDeepSeekMessage,
  createDeepSeekProvider,
  DEEPSEEK_API_BASE,
  deepSeekErrorDetail,
  parseDeepSeekReasoning,
} from './deepseek-provider.js';

const REQ = {
  model: 'deepseek-test-model',
  prompt: 'PROMPT',
  imageBase64: 'QUJD',
  maxTokens: 300,
  timeoutMs: 5000,
};

function mockFetch(responder: () => Response | Promise<Response>) {
  const seen: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const f = ((input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return Promise.resolve(responder());
  }) as typeof fetch;
  return { f, seen };
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const answer = (content: unknown = '{"lines":[]}', finish = 'stop') => ({
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finish }],
  usage: { prompt_tokens: 900, completion_tokens: 120 },
});

describe('DeepSeek provider (mocked; CI never calls the real API)', () => {
  it('posts the photo as a data address with the key in the Authorization header', async () => {
    const { f, seen } = mockFetch(() => reply(answer()));
    const r = await createDeepSeekProvider('test-key-123', { fetch: f, reasoning: 'none' }).read(
      REQ,
    );
    expect(r).toMatchObject({ ok: true, text: '{"lines":[]}' });
    expect(r.ok && r.usage).toEqual({ inputTokens: 900, outputTokens: 120 });
    expect(seen[0]?.url).toBe(`${DEEPSEEK_API_BASE}/chat/completions`);
    expect(seen[0]?.url).not.toContain('test-key-123');
    expect(seen[0]?.headers.get('authorization')).toBe('Bearer test-key-123');
    expect(seen[0]?.body).toEqual({
      model: 'deepseek-test-model',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } },
            { type: 'text', text: 'PROMPT' },
          ],
        },
      ],
      max_tokens: 300,
      stream: false,
      thinking: { type: 'disabled' },
    });
  });

  it('sends the system prompt first, and the reasoning level when one is set', () => {
    const body = buildDeepSeekBody({ ...REQ, system: 'SYS' }, 'low');
    expect((body.messages as { role: string }[]).map((m) => m.role)).toEqual(['system', 'user']);
    expect(body.reasoning_effort).toBe('low');
    expect(body.thinking).toBeUndefined();
    // No level set: the service's own default, neither field sent.
    const plain = buildDeepSeekBody(REQ);
    expect(plain.reasoning_effort).toBeUndefined();
    expect(plain.thinking).toBeUndefined();
  });

  it('reads the reasoning level from settings, and ignores anything else', () => {
    expect(parseDeepSeekReasoning(' LOW ')).toBe('low');
    expect(parseDeepSeekReasoning('max')).toBe('max');
    expect(parseDeepSeekReasoning('extreme')).toBeUndefined();
    expect(parseDeepSeekReasoning(undefined)).toBeUndefined();
  });

  it('reports a cut-off answer, with the finish word and tokens for the log', async () => {
    const { f } = mockFetch(() => reply(answer('{"lines":[', 'length')));
    const r = await createDeepSeekProvider('k', { fetch: f }).read(REQ);
    expect(r).toMatchObject({
      ok: false,
      reason: 'max_tokens',
      finishReason: 'length',
      usage: { inputTokens: 900, outputTokens: 120 },
    });
  });

  it('reports a declined photo as a refusal', async () => {
    const { f } = mockFetch(() => reply(answer('', 'content_filter')));
    expect(await createDeepSeekProvider('k', { fetch: f }).read(REQ)).toMatchObject({
      ok: false,
      kind: 'refusal',
    });
  });

  it('does not take a partial answer as read when the service ran short', async () => {
    const { f } = mockFetch(() => reply(answer('{"lines":[]}', 'insufficient_system_resource')));
    expect(await createDeepSeekProvider('k', { fetch: f }).read(REQ)).toMatchObject({
      ok: false,
      reason: 'no_text',
      finishReason: 'insufficient_system_resource',
    });
  });

  it('reports an empty answer', async () => {
    const { f } = mockFetch(() => reply(answer('  ')));
    expect(await createDeepSeekProvider('k', { fetch: f }).read(REQ)).toMatchObject({
      ok: false,
      reason: 'no_text',
    });
  });

  it("passes on the service's status and error, with any key removed", async () => {
    const { f } = mockFetch(() =>
      reply(
        {
          error: {
            message: 'Authentication Fails, Your api key: sk-abcdef0123456789 is invalid',
            type: 'authentication_error',
            code: 'invalid_request_error',
          },
        },
        401,
      ),
    );
    const r = await createDeepSeekProvider('sk-abcdef0123456789', { fetch: f }).read(REQ);
    expect(r).toMatchObject({ ok: false, reason: 'api_status', status: 401 });
    expect(JSON.stringify(r)).not.toContain('abcdef0123456789');
    expect(!r.ok && r.apiError?.type).toBe('authentication_error');
  });

  it('keeps only safe-looking words from an error body', () => {
    expect(deepSeekErrorDetail({ error: { type: 'bad type!', code: 42, message: 7 } })).toEqual({
      type: 'unknown',
      message: '',
    });
    expect(deepSeekErrorDetail(null)).toEqual({ type: 'unknown', message: '' });
    expect(cleanDeepSeekMessage('x'.repeat(400))).toBe('[removed]');
    expect(cleanDeepSeekMessage('a  b\n c')).toBe('a b c');
  });

  it('says the service could not be reached, or did not answer in time', async () => {
    const down = (() => Promise.reject(new TypeError('network'))) as typeof fetch;
    expect(await createDeepSeekProvider('k', { fetch: down }).read(REQ)).toMatchObject({
      ok: false,
      reason: 'unreachable',
    });
    const hang = ((_: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      })) as typeof fetch;
    expect(
      await createDeepSeekProvider('k', { fetch: hang }).read({ ...REQ, timeoutMs: 5 }),
    ).toMatchObject({ ok: false, kind: 'timeout' });
  });

  it('refuses a model name that could change the address', async () => {
    const { f, seen } = mockFetch(() => reply(answer()));
    expect(
      await createDeepSeekProvider('k', { fetch: f }).read({ ...REQ, model: '../x?y' }),
    ).toMatchObject({ ok: false });
    expect(seen).toHaveLength(0);
  });
});
