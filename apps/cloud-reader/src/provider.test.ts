import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import {
  apiErrorDetail,
  bedrockModelId,
  createAnthropicProvider,
  createBedrockProvider,
  extractJsonObject,
  isAwsRegion,
} from './provider.js';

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

  it('names itself anthropic, for the log', () => {
    expect(createAnthropicProvider('k').name).toBe('anthropic');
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

  it('an API error never leaks the key', async () => {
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
    if (!r.ok) {
      expect(r.message).toBe('The model service answered 401');
      expect(r.apiError?.type).toBe('authentication_error');
      expect(r.apiError?.message).toBe('invalid x-api-key sk-ant-[removed]');
    }
  });

  it("keeps the service's error type, code and message on a 400, for the log", async () => {
    const f = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: 'Your credit balance is too low to access the Anthropic API.',
              details: { error_code: 'credit_balance_too_low' },
            },
          }),
          {
            status: 400,
            headers: { 'content-type': 'application/json', 'request-id': 'req_011ABC' },
          },
        ),
      )) as typeof fetch;
    const r = await createAnthropicProvider('k', f).read(REQ);
    expect(r).toMatchObject({
      ok: false,
      kind: 'error',
      reason: 'api_status',
      status: 400,
      message: 'The model service answered 400',
      apiError: {
        type: 'invalid_request_error',
        code: 'credit_balance_too_low',
        message: 'Your credit balance is too low to access the Anthropic API.',
        requestId: 'req_011ABC',
      },
    });
  });
});

describe('Bedrock provider (mocked; CI never calls AWS)', () => {
  const SONNET = { ...REQ, model: 'claude-sonnet-5-5' };
  const bedrock = (f: typeof fetch) => createBedrockProvider('k', 'eu-west-1', undefined, f);

  it("calls Bedrock's Anthropic endpoint in the region, with the Bedrock key", async () => {
    const { f, seen } = mockFetch(() => messageJson());
    const provider = createBedrockProvider('bedrock-test-key', 'eu-west-1', undefined, f);
    expect(provider.name).toBe('bedrock');
    const r = await provider.read(SONNET);
    expect(r).toMatchObject({ ok: true, text: '{"batch":"X1"}' });
    const url = 'https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic/v1/messages';
    expect(seen[0]?.url).toBe(url);
    expect(seen[0]?.headers.get('authorization')).toBe('Bearer bedrock-test-key');
  });

  it('sends the same body as Anthropic, with the global profile id', async () => {
    const a = mockFetch(() => messageJson());
    const b = mockFetch(() => messageJson());
    const req = { ...SONNET, system: 'RULES' };
    await createAnthropicProvider('k', a.f).read(req);
    await bedrock(b.f).read(req);
    expect(b.seen[0]?.body.model).toBe('global.anthropic.claude-sonnet-5-5');
    expect({ ...b.seen[0]?.body, model: 'x' }).toEqual({ ...a.seen[0]?.body, model: 'x' });
  });

  it('keeps between_tools for Sonnet 5.5 and disabled for Haiku when thinking is off', async () => {
    const sonnet = mockFetch(() => messageJson());
    await bedrock(sonnet.f).read({ ...SONNET, disableThinking: true });
    expect(sonnet.seen[0]?.body.thinking).toEqual({ type: 'between_tools' });
    const haiku = mockFetch(() => messageJson());
    await bedrock(haiku.f).read({ ...REQ, disableThinking: true });
    expect(haiku.seen[0]?.body.model).toBe('global.anthropic.claude-haiku-5-5');
    expect(haiku.seen[0]?.body.thinking).toEqual({ type: 'disabled' });
  });

  it('uses another prefix when set, and leaves an id that already has a dot alone', async () => {
    const eu = mockFetch(() => messageJson());
    await createBedrockProvider('k', 'eu-central-1', 'eu.anthropic.', eu.f).read(SONNET);
    expect(eu.seen[0]?.body.model).toBe('eu.anthropic.claude-sonnet-5-5');
    expect(bedrockModelId('us.anthropic.claude-sonnet-5-5')).toBe('us.anthropic.claude-sonnet-5-5');
    expect(bedrockModelId('claude-haiku-5-5', 'anthropic.')).toBe('anthropic.claude-haiku-5-5');
  });

  it('refuses a region or prefix that could send the key somewhere else', () => {
    for (const region of ['eu-west-1.evil.com', 'evil.com/x?', '', 'EU-WEST-1', 'eu-west-1/']) {
      expect(isAwsRegion(region)).toBe(false);
      expect(() => createBedrockProvider('k', region)).toThrow();
    }
    expect(isAwsRegion('us-gov-west-1')).toBe(true);
    expect(() => createBedrockProvider('k', 'eu-west-1', 'evil.')).toThrow();
  });

  it("logs AWS's own error shape without the key", async () => {
    const FAKE_KEY = 'ABSKQmVkcm9ja0FQSUtleS1zZWNyZXQ+/=';
    const f = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({ message: `Authentication failed for key ${FAKE_KEY} please check` }),
          {
            status: 403,
            headers: {
              'content-type': 'application/json',
              'x-amzn-errortype': 'AccessDeniedException:http://internal.amazon.com/coral/',
              'x-amzn-requestid': '0d3c6a1e-7b2f-4c11-9a55-2f1e3d4c5b6a',
            },
          },
        ),
      )) as typeof fetch;
    const r = await bedrock(f).read(SONNET);
    expect(JSON.stringify(r)).not.toContain('QmVkcm9ja0FQSUtleS1zZWNyZXQ');
    expect(r).toMatchObject({
      ok: false,
      kind: 'error',
      reason: 'api_status',
      status: 403,
      message: 'The model service answered 403',
      apiError: {
        type: 'AccessDeniedException',
        message: 'Authentication failed for key ABSK[removed] please check',
        requestId: '0d3c6a1e-7b2f-4c11-9a55-2f1e3d4c5b6a',
      },
    });
  });

  it('maps a refusal and an unreachable service the same way as Anthropic', async () => {
    const refusal = mockFetch(() => messageJson({ stop_reason: 'refusal', content: [] }));
    const declined = await bedrock(refusal.f).read(SONNET);
    expect(declined).toMatchObject({ ok: false, kind: 'refusal', reason: 'refusal' });
    const down = (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch;
    const lost = await bedrock(down).read(SONNET);
    expect(lost).toMatchObject({ ok: false, kind: 'error', reason: 'unreachable' });
  });
});

describe('apiErrorDetail', () => {
  const make = (body: unknown, status = 400) =>
    Anthropic.APIError.generate(status, body as object, undefined, new Headers());

  it('removes anything shaped like a key and cuts long messages', () => {
    const long = 'x '.repeat(400);
    const d = apiErrorDetail(
      make({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: `bad key sk-ant-api03-AbC_dEf and token ${'Q'.repeat(40)} ${long}`,
        },
      }),
    );
    expect(d.type).toBe('invalid_request_error');
    expect(d.message).not.toContain('AbC_dEf');
    expect(d.message).not.toContain('Q'.repeat(40));
    expect(d.message.length).toBeLessThanOrEqual(300);
  });

  it('falls back to unknown for an odd type and leaves out a missing message', () => {
    const d = apiErrorDetail(make({ type: 'error', error: { type: 'Weird Type!' } }, 500));
    expect(d).toEqual({ type: 'unknown', message: '' });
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
