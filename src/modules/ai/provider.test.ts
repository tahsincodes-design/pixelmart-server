import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../../shared/errors.js';
import {
  AiError,
  AiUnavailableError,
  createAbortError,
  toAiError,
  toAiUnavailableError,
} from './ai.errors.js';
import {
  createAiProvider,
  type AiProvider,
  type AiProviderConfig,
} from './provider.js';
import { MockAiProvider } from './providers/mock.provider.js';
import { OpenAICompatibleProvider } from './providers/openai-compatible.provider.js';

function baseConfig(overrides: Partial<AiProviderConfig> = {}): AiProviderConfig {
  return {
    aiProvider: undefined,
    aiBaseUrl: undefined,
    aiApiKey: undefined,
    aiModel: undefined,
    aiTimeoutMs: 12_000,
    aiMaxOutputTokens: 600,
    aiMaxOutputChars: 8_000,
    isProduction: false,
    ...overrides,
  };
}

function providerStub(name: string): AiProvider {
  return {
    name,
    available: true,
    generate: async () => ({ text: '{}' }),
  };
}

test('provider selection returns null when AI is unconfigured', () => {
  const provider = createAiProvider(baseConfig());
  assert.equal(provider, null);
});

test('provider factory selects the deterministic mock provider', () => {
  const provider = createAiProvider(baseConfig({ aiProvider: 'mock' }));
  assert.ok(provider instanceof MockAiProvider);
  assert.equal(provider?.name, 'mock');
  assert.equal(provider?.available, true);
});

test('provider factory rejects the mock provider in production', () => {
  assert.throws(
    () => createAiProvider(baseConfig({ aiProvider: 'mock', isProduction: true })),
    (error: unknown) => error instanceof AiError && error.kind === 'configuration',
  );
});

test('provider factory validates openai-compatible configuration before adapter use', () => {
  assert.throws(
    () => createAiProvider(baseConfig({ aiProvider: 'openai-compatible' })),
    (error: unknown) =>
      error instanceof AiError &&
      error.kind === 'configuration' &&
      error.message.includes('AI_BASE_URL') &&
      error.message.includes('AI_API_KEY') &&
      error.message.includes('AI_MODEL'),
  );

  const configured = createAiProvider(
    baseConfig({
      aiProvider: 'openai-compatible',
      aiBaseUrl: 'https://provider.example.com/v1',
      aiApiKey: 'test-placeholder-key',
      aiModel: 'test-model',
    }),
  );
  assert.ok(configured instanceof OpenAICompatibleProvider);
  assert.equal(configured.name, 'openai-compatible');
  assert.equal(configured.available, true);
});

test('provider factory selects injected adapters only from config', () => {
  const selected: string[] = [];
  const adapter = (name: string) => (config: AiProviderConfig) => {
    selected.push(`${name}:${config.aiModel ?? 'none'}`);
    return providerStub(name);
  };

  const openAi = createAiProvider(
    baseConfig({
      aiProvider: 'openai-compatible',
      aiBaseUrl: 'https://provider.example.com/v1',
      aiApiKey: 'test-placeholder-key',
      aiModel: 'test-model',
    }),
    { adapters: { 'openai-compatible': adapter('openai-compatible') } },
  );
  assert.equal(openAi?.name, 'openai-compatible');

  const mock = createAiProvider(baseConfig({ aiProvider: 'mock' }), {
    adapters: { mock: adapter('mock') },
  });
  assert.equal(mock?.name, 'mock');
  assert.deepEqual(selected, ['openai-compatible:test-model', 'mock:none']);
});

test('mock provider returns deterministic scripted responses and records calls', async () => {
  const provider = new MockAiProvider({
    responses: [
      { text: '{"ok":true}', usage: { inputTokens: 3, outputTokens: 2 } },
      { text: '<b>sanitize me</b>' },
    ],
  });
  const controller = new AbortController();
  const input = {
    system: 'system',
    user: 'user',
    maxOutputTokens: 100,
    signal: controller.signal,
  };

  assert.deepEqual(await provider.generate(input), {
    text: '{"ok":true}',
    usage: { inputTokens: 3, outputTokens: 2 },
  });
  assert.deepEqual(await provider.generate(input), { text: '<b>sanitize me</b>' });
  assert.deepEqual(await provider.generate(input), { text: '{}' });
  assert.equal(provider.callCount, 3);
  assert.equal(provider.calls[0]?.user, 'user');
});

test('mock provider supports scripted failures, unavailability and aborts', async () => {
  const failure = new Error('provider failure');
  const provider = new MockAiProvider({ responses: [{ error: failure }] });
  const input = {
    system: 'system',
    user: 'user',
    maxOutputTokens: 100,
    signal: new AbortController().signal,
  };

  await assert.rejects(provider.generate(input), (error: unknown) => error === failure);
  await assert.rejects(
    new MockAiProvider({ available: false }).generate(input),
    (error: unknown) => error instanceof AiError && error.kind === 'unavailable',
  );

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    provider.generate({ ...input, signal: aborted.signal }),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );

  const slow = new MockAiProvider({ responses: [{ text: 'late', delayMs: 100 }] });
  const controller = new AbortController();
  const pending = slow.generate({ ...input, signal: controller.signal });
  controller.abort();
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );
});

test('AI failure handling maps provider errors to 503 AI_UNAVAILABLE safely', () => {
  const secret = 'sk-test-must-not-leak';
  const unavailable = toAiUnavailableError(new Error(`upstream failed with ${secret}`));
  assert.ok(unavailable instanceof AppError);
  assert.ok(unavailable instanceof AiUnavailableError);
  assert.equal(unavailable.statusCode, 503);
  assert.equal(unavailable.code, 'AI_UNAVAILABLE');
  assert.equal(unavailable.message.includes(secret), false);
  assert.equal(unavailable.kind, 'provider_error');

  const timeout = toAiUnavailableError(createAbortError());
  assert.equal(timeout.code, 'AI_UNAVAILABLE');
  assert.equal(timeout.kind, 'timeout');

  const normalized = toAiError(new Error('raw'), 'rate_limited');
  assert.equal(normalized.kind, 'rate_limited');
  assert.equal(normalized.message, 'The AI provider request failed.');
});
