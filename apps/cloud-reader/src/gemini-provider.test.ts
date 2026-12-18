import { describe, expect, it } from 'vitest';
import {
  buildGeminiBody,
  cleanGeminiMessage,
  createGeminiProvider,
  GEMINI_API_BASE,
} from './gemini-provider.js';

const REQ = {
  model: 'gemini-test-model',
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

const answer = (over: Record<string, unknown> = {}) => ({
  candidates: [
    {
      content: {
        parts: [
          { text: 'thinking about it', thought: true },
          { text: '{"lines":' },
          { text: '[]}' },
        ],
      },
      finishReason: 'STOP',
      ...over,
    },
  ],
  usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 300, thoughtsTokenCount: 50 },
});

describe('Gemini provider (mocked; CI never calls the real API)', () => {
  it('posts the photo and prompt with the key in a header, never in the address', async () => {
    const { f, seen } = mockFetch(() => reply(answer()));
    const r = await createGeminiProvider('test-key-123', { fetch: f }).read(REQ);
    expect(r.ok).toBe(true);
    expect(seen[0]?.url).toBe(`${GEMINI_API_BASE}/models/gemini-test-model:generateContent`);
    expect(seen[0]?.url).not.toContain('test-key-123');
    expect(seen[0]?.headers.get('x-goog-api-key')).toBe('test-key-123');
    const body = seen[0]?.body as { contents: { parts: Record<string, unknown>[] }[] };
    expect(body.contents[0]?.parts[0]).toEqual({
      inline_data: { mime_type: 'image/jpeg', data: 'QUJD' },
    });
    expect(body.contents[0]?.parts[1]).toEqual({ text: 'PROMPT' });
    expect(seen[0]?.body).toMatchObject({ generationConfig: { maxOutputTokens: 300 } });
    expect(seen[0]?.body).not.toHaveProperty('system_instruction');
  });

  it('sends rules as a system instruction, outside the turn with the photo', () => {
    const body = buildGeminiBody({ ...REQ, system: 'RULES' });
    expect(body.system_instruction).toEqual({ parts: [{ text: 'RULES' }] });
    expect(JSON.stringify(body.contents)).not.toContain('RULES');
  });

  it('returns the answer text without thought parts, and the tokens billed', async () => {
    const { f } = mockFetch(() => reply(answer()));
    const r = await createGeminiProvider('k', { fetch: f }).read(REQ);
    expect(r).toMatchObject({
      ok: true,
      text: '{"lines":[]}',
      usage: { inputTokens: 1200, outputTokens: 350 },
    });
  });

  it('treats a cut-off answer as max_tokens', async () => {
    const { f } = mockFetch(() => reply(answer({ finishReason: 'MAX_TOKENS' })));
    const r = await createGeminiProvider('k', { fetch: f }).read(REQ);
    expect(r).toMatchObject({ ok: false, kind: 'error', reason: 'max_tokens' });
  });

  it('treats a safety stop or a blocked prompt as a refusal', async () => {
    const safety = mockFetch(() => reply(answer({ finishReason: 'SAFETY' })));
    expect(await createGeminiProvider('k', { fetch: safety.f }).read(REQ)).toMatchObject({
      ok: false,
      kind: 'refusal',
    });
    const blocked = mockFetch(() => reply({ promptFeedback: { blockReason: 'OTHER' } }));
    expect(await createGeminiProvider('k', { fetch: blocked.f }).read(REQ)).toMatchObject({
      ok: false,
      kind: 'refusal',
    });
  });

  it('treats an empty answer as no_text', async () => {
    const { f } = mockFetch(() => reply(answer({ content: { parts: [] } })));
    expect(await createGeminiProvider('k', { fetch: f }).read(REQ)).toMatchObject({
      ok: false,
      reason: 'no_text',
    });
  });

  it('passes on "too many requests" once, without retrying', async () => {
    const { f, seen } = mockFetch(() =>
      reply({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } }, 429),
    );
    const r = await createGeminiProvider('k', { fetch: f }).read(REQ);
    expect(r).toMatchObject({
      ok: false,
      kind: 'error',
      reason: 'api_status',
      status: 429,
      apiError: { type: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' },
    });
    expect(seen).toHaveLength(1);
  });

  it('removes anything key-like from the error message it keeps', async () => {
    // Built at run time so no key-shaped text sits in the repo.
    const fakeKey = ['AI', 'za', 'Sy', 'FAKE'.repeat(8), '00'].join('');
    const leaked = `API key not valid: ${fakeKey} and ${'x'.repeat(40)}`;
    const { f } = mockFetch(() =>
      reply({ error: { status: 'INVALID_ARGUMENT', message: leaked } }, 400),
    );
    const r = await createGeminiProvider('k', { fetch: f }).read(REQ);
    expect(r.ok).toBe(false);
    const text = JSON.stringify(r);
    expect(text).not.toContain(fakeKey);
    expect(text).not.toContain('x'.repeat(40));
    expect(cleanGeminiMessage('a'.repeat(500)).length).toBeLessThanOrEqual(300);
  });

  it('reports an unreachable service and a timeout apart', async () => {
    const down = (() => Promise.reject(new TypeError('network'))) as typeof fetch;
    expect(await createGeminiProvider('k', { fetch: down }).read(REQ)).toMatchObject({
      ok: false,
      reason: 'unreachable',
    });
    const slow = ((_: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      })) as typeof fetch;
    expect(
      await createGeminiProvider('k', { fetch: slow }).read({ ...REQ, timeoutMs: 10 }),
    ).toMatchObject({ ok: false, kind: 'timeout', reason: 'timeout' });
  });

  it('refuses a model name that could change the address', async () => {
    const { f, seen } = mockFetch(() => reply(answer()));
    const r = await createGeminiProvider('k', { fetch: f }).read({
      ...REQ,
      model: '../files?x=1',
    });
    expect(r.ok).toBe(false);
    expect(seen).toHaveLength(0);
  });
});
