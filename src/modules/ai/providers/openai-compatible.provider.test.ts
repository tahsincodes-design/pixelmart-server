import assert from 'node:assert/strict';
import test from 'node:test';
import { AiError } from '../ai.errors.js';
import type { AiProviderConfig } from '../provider.js';
import { OpenAICompatibleProvider } from './openai-compatible.provider.js';

function config(overrides: Partial<AiProviderConfig> = {}): AiProviderConfig {
  return {
    aiProvider: 'openai-compatible',
    aiBaseUrl: 'https://provider.example.com/v1/',
    aiApiKey: 'test-placeholder-key',
    aiModel: 'test-model',
    aiTimeoutMs: 12_000,
    aiMaxOutputTokens: 600,
    aiMaxOutputChars: 8_000,
    isProduction: false,
    ...overrides,
  };
}

function input(overrides: Partial<{ maxOutputTokens: number; signal: AbortSignal }> = {}) {
  return {
    system: 'system instructions',
    user: '{"query":"ui kit"}',
    maxOutputTokens: 100,
    signal: overrides.signal ?? new AbortController().signal,
    ...(overrides.maxOutputTokens !== undefined
      ? { maxOutputTokens: overrides.maxOutputTokens }
      : {}),
  };
}

test('openai-compatible provider sends a bounded chat completion request and parses output', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), ...(init !== undefined ? { init } : {}) });
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: '{"keywords":"ui kit"}' } }],
        usage: { prompt_tokens: 21, completion_tokens: 8 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  const provider = new OpenAICompatibleProvider(
    config({ aiBaseUrl: 'https://provider.example.com/v1/' }),
    { fetchImpl },
  );
  const result = await provider.generate(input({ maxOutputTokens: 1_000 }));

  assert.deepEqual(result, {
    text: '{"keywords":"ui kit"}',
    usage: { inputTokens: 21, outputTokens: 8 },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://provider.example.com/v1/chat/completions');
  const headers = calls[0]?.init?.headers as Record<string, string>;
  assert.equal(headers.Authorization, 'Bearer test-placeholder-key');
  assert.equal(headers['Content-Type'], 'application/json');

  const body = JSON.parse(String(calls[0]?.init?.body)) as {
    model: string;
    messages: Array<{ role: string; content: string }>;
    max_tokens: number;
    temperature: number;
    response_format: { type: string };
    reasoning_effort?: string;
  };
  assert.equal(body.model, 'test-model');
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'system instructions' },
    { role: 'user', content: '{"query":"ui kit"}' },
  ]);
  assert.equal(body.max_tokens, 600);
  assert.equal(body.temperature, 0);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal('reasoning_effort' in body, false);
});

test('openai-compatible provider sets low reasoning effort for Gemini 3 thinking models', async () => {
  let requestBody: Record<string, unknown> = {};
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '{"keywords":"ui kit"}' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  const provider = new OpenAICompatibleProvider(
    config({ aiModel: 'gemini-3.8-flash' }),
    { fetchImpl },
  );
  await provider.generate(input({ maxOutputTokens: 600 }));

  assert.equal(requestBody.model, 'gemini-3.8-flash');
  assert.equal(requestBody.max_tokens, 600);
  assert.equal(requestBody.temperature, 0);
  assert.deepEqual(requestBody.response_format, { type: 'json_object' });
  assert.equal(requestBody.reasoning_effort, 'low');
});

test('openai-compatible provider accepts a base URL that already ends in chat/completions', async () => {
  let url = '';
  const fetchImpl = (async (target: string | URL | Request) => {
    url = String(target);
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '{}' } }] }),
      { status: 200 },
    );
  }) as typeof fetch;

  const provider = new OpenAICompatibleProvider(
    config({ aiBaseUrl: 'https://provider.example.com/v1/chat/completions' }),
    { fetchImpl },
  );
  await provider.generate(input());
  assert.equal(url, 'https://provider.example.com/v1/chat/completions');
});

test('openai-compatible provider maps HTTP failures without exposing bodies or credentials', async () => {
  const secretBody = 'upstream-secret-response-body';
  const makeProvider = (status: number) =>
    new OpenAICompatibleProvider(config(), {
      fetchImpl: (async () =>
        new Response(secretBody, { status })) as typeof fetch,
    });

  await assert.rejects(
    makeProvider(429).generate(input()),
    (error: unknown) =>
      error instanceof AiError &&
      error.kind === 'rate_limited' &&
      !error.message.includes(secretBody) &&
      !error.message.includes('test-placeholder-key'),
  );
  await assert.rejects(
    makeProvider(500).generate(input()),
    (error: unknown) =>
      error instanceof AiError &&
      error.kind === 'provider_error' &&
      !error.message.includes(secretBody) &&
      !error.message.includes('test-placeholder-key'),
  );
});

test('openai-compatible provider rejects malformed and oversize responses', async () => {
  const payloads = [
    'not json',
    '{}',
    '{"choices":[]}',
    '{"choices":[{"message":{}}]}',
    '{"choices":[{"message":{"content":123}}]}',
    '{"choices":[{"message":{"content":"   "}}]}',
  ];

  for (const payload of payloads) {
    const provider = new OpenAICompatibleProvider(config(), {
      fetchImpl: (async () =>
        new Response(payload, { status: 200 })) as typeof fetch,
    });
    await assert.rejects(
      provider.generate(input()),
      (error: unknown) =>
        error instanceof AiError &&
        error.kind === 'invalid_output' &&
        !error.message.includes(payload),
      `expected invalid_output for ${payload}`,
    );
  }

  const oversize = new OpenAICompatibleProvider(
    config({ aiMaxOutputChars: 200 }),
    {
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'x'.repeat(201) } }],
          }),
          { status: 200 },
        )) as typeof fetch,
    },
  );
  await assert.rejects(
    oversize.generate(input()),
    (error: unknown) => error instanceof AiError && error.kind === 'invalid_output',
  );
});

test('openai-compatible provider honours timeout and caller aborts', async () => {
  const abortAwareFetch = ((
    _url: string | URL | Request,
    init?: RequestInit,
  ) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    })) as typeof fetch;

  const slow = new OpenAICompatibleProvider(config({ aiTimeoutMs: 10 }), {
    fetchImpl: abortAwareFetch,
  });
  await assert.rejects(
    slow.generate(input()),
    (error: unknown) => error instanceof AiError && error.kind === 'timeout',
  );

  const preAborted = new AbortController();
  preAborted.abort();
  const provider = new OpenAICompatibleProvider(config(), {
    fetchImpl: abortAwareFetch,
  });
  await assert.rejects(
    provider.generate(input({ signal: preAborted.signal })),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );

  const inFlight = new AbortController();
  const pending = provider.generate(input({ signal: inFlight.signal }));
  inFlight.abort();
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );
});

test('openai-compatible provider requires credentials configuration and wraps network errors', async () => {
  assert.throws(
    () => new OpenAICompatibleProvider(config({ aiApiKey: undefined })),
    (error: unknown) => error instanceof AiError && error.kind === 'configuration',
  );

  const failing = new OpenAICompatibleProvider(config(), {
    fetchImpl: (async () => {
      throw new Error('network down test-placeholder-key');
    }) as typeof fetch,
  });
  await assert.rejects(
    failing.generate(input()),
    (error: unknown) =>
      error instanceof AiError &&
      error.kind === 'provider_error' &&
      !error.message.includes('test-placeholder-key'),
  );
});
