import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEnvConfig } from './env.js';

const BASE_ENV = {
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://127.0.0.1:27017',
  DB_NAME: 'pixelmart_test',
  BETTER_AUTH_URL: 'http://localhost:4000/api/auth',
  BETTER_AUTH_SECRET: 'test-secret-that-is-at-least-32-characters',
};

const PRODUCTION_ENV = {
  ...BASE_ENV,
  NODE_ENV: 'production',
  BETTER_AUTH_URL: 'https://app.example.com/api/auth',
  STORAGE_DRIVER: 's3',
  S3_BUCKET_PRIVATE: 'pixelmart-private-test',
};

function issuePaths(result: ReturnType<typeof parseEnvConfig>): string[] {
  return result.success
    ? []
    : result.error.issues.map((issue) => issue.path.join('.') || 'env');
}

test('AI env defaults keep AI unconfigured and conditional flags off', () => {
  const result = parseEnvConfig(BASE_ENV);
  assert.equal(result.success, true);
  assert.ok(result.success);
  assert.equal(result.data.AI_PROVIDER, undefined);
  assert.equal(result.data.AI_TIMEOUT_MS, 12_000);
  assert.equal(result.data.AI_MAX_INPUT_CHARS, 500);
  assert.equal(result.data.AI_MAX_OUTPUT_TOKENS, 600);
  assert.equal(result.data.AI_MAX_OUTPUT_CHARS, 8_000);
  assert.equal(result.data.AI_RATE_LIMIT_WINDOW_SECONDS, 60);
  assert.equal(result.data.AI_RATE_LIMIT_MAX, 10);
  assert.equal(result.data.AI_DAILY_CAP_CATALOG_SEARCH, 100);
  assert.equal(result.data.AI_DAILY_CAP_LISTING_ASSISTANT, 50);
  assert.equal(result.data.AI_DAILY_CAP_RECOMMENDATIONS, 200);
  assert.equal(result.data.AI_DAILY_CAP_MODERATION_ASSIST, 100);
  assert.equal(result.data.FEATURE_AI_RECOMMENDATIONS, false);
  assert.equal(result.data.FEATURE_AI_MODERATION_ASSIST, false);
});

test('AI env parses mock provider, caps and feature flags', () => {
  const result = parseEnvConfig({
    ...BASE_ENV,
    AI_PROVIDER: 'mock',
    AI_TIMEOUT_MS: '5000',
    AI_MAX_INPUT_CHARS: '750',
    AI_MAX_OUTPUT_TOKENS: '256',
    AI_MAX_OUTPUT_CHARS: '4000',
    AI_RATE_LIMIT_WINDOW_SECONDS: '30',
    AI_RATE_LIMIT_MAX: '5',
    AI_DAILY_CAP_CATALOG_SEARCH: '25',
    AI_DAILY_CAP_LISTING_ASSISTANT: '15',
    AI_DAILY_CAP_RECOMMENDATIONS: '75',
    AI_DAILY_CAP_MODERATION_ASSIST: '40',
    FEATURE_AI_RECOMMENDATIONS: 'true',
    FEATURE_AI_MODERATION_ASSIST: 'false',
  });
  assert.equal(result.success, true);
  assert.ok(result.success);
  assert.equal(result.data.AI_PROVIDER, 'mock');
  assert.equal(result.data.AI_TIMEOUT_MS, 5_000);
  assert.equal(result.data.AI_MAX_INPUT_CHARS, 750);
  assert.equal(result.data.AI_MAX_OUTPUT_TOKENS, 256);
  assert.equal(result.data.AI_MAX_OUTPUT_CHARS, 4_000);
  assert.equal(result.data.AI_RATE_LIMIT_WINDOW_SECONDS, 30);
  assert.equal(result.data.AI_RATE_LIMIT_MAX, 5);
  assert.equal(result.data.AI_DAILY_CAP_CATALOG_SEARCH, 25);
  assert.equal(result.data.AI_DAILY_CAP_LISTING_ASSISTANT, 15);
  assert.equal(result.data.AI_DAILY_CAP_RECOMMENDATIONS, 75);
  assert.equal(result.data.AI_DAILY_CAP_MODERATION_ASSIST, 40);
  assert.equal(result.data.FEATURE_AI_RECOMMENDATIONS, true);
  assert.equal(result.data.FEATURE_AI_MODERATION_ASSIST, false);
});

test('AI env validates openai-compatible configuration and production https', () => {
  const valid = parseEnvConfig({
    ...PRODUCTION_ENV,
    AI_PROVIDER: 'openai-compatible',
    AI_BASE_URL: 'https://provider.example.com/v1',
    AI_API_KEY: 'test-placeholder-key',
    AI_MODEL: 'test-model',
    AI_IP_HASH_SECRET: 'test-ip-hash-secret',
  });
  assert.equal(valid.success, true);

  const httpBase = parseEnvConfig({
    ...PRODUCTION_ENV,
    AI_PROVIDER: 'openai-compatible',
    AI_BASE_URL: 'http://provider.example.com/v1',
    AI_API_KEY: 'test-placeholder-key',
    AI_MODEL: 'test-model',
    AI_IP_HASH_SECRET: 'test-ip-hash-secret',
  });
  assert.equal(httpBase.success, false);
  assert.ok(issuePaths(httpBase).includes('AI_BASE_URL'));

  const missingIpSecret = parseEnvConfig({
    ...PRODUCTION_ENV,
    AI_PROVIDER: 'openai-compatible',
    AI_BASE_URL: 'https://provider.example.com/v1',
    AI_API_KEY: 'test-placeholder-key',
    AI_MODEL: 'test-model',
  });
  assert.equal(missingIpSecret.success, false);
  assert.ok(issuePaths(missingIpSecret).includes('AI_IP_HASH_SECRET'));
});

test('AI env rejects mock provider in production', () => {
  const result = parseEnvConfig({
    ...PRODUCTION_ENV,
    AI_PROVIDER: 'mock',
    AI_IP_HASH_SECRET: 'test-ip-hash-secret',
  });
  assert.equal(result.success, false);
  assert.ok(issuePaths(result).includes('AI_PROVIDER'));
});

test('AI env requires base URL, key and model for openai-compatible', () => {
  const result = parseEnvConfig({
    ...BASE_ENV,
    AI_PROVIDER: 'openai-compatible',
  });
  assert.equal(result.success, false);
  const paths = issuePaths(result);
  assert.ok(paths.includes('AI_BASE_URL'));
  assert.ok(paths.includes('AI_API_KEY'));
  assert.ok(paths.includes('AI_MODEL'));
});

test('AI env rejects invalid provider names, URLs, numeric ranges and flags', () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ AI_PROVIDER: 'unknown' }, 'AI_PROVIDER'],
    [{ AI_BASE_URL: 'ftp://provider.example.com' }, 'AI_BASE_URL'],
    [{ AI_BASE_URL: 'https://user:pass@provider.example.com' }, 'AI_BASE_URL'],
    [{ AI_TIMEOUT_MS: '999' }, 'AI_TIMEOUT_MS'],
    [{ AI_TIMEOUT_MS: '30001' }, 'AI_TIMEOUT_MS'],
    [{ AI_MAX_INPUT_CHARS: '49' }, 'AI_MAX_INPUT_CHARS'],
    [{ AI_MAX_INPUT_CHARS: '2001' }, 'AI_MAX_INPUT_CHARS'],
    [{ AI_MAX_OUTPUT_TOKENS: '63' }, 'AI_MAX_OUTPUT_TOKENS'],
    [{ AI_MAX_OUTPUT_TOKENS: '4097' }, 'AI_MAX_OUTPUT_TOKENS'],
    [{ AI_MAX_OUTPUT_CHARS: '199' }, 'AI_MAX_OUTPUT_CHARS'],
    [{ AI_RATE_LIMIT_WINDOW_SECONDS: '0' }, 'AI_RATE_LIMIT_WINDOW_SECONDS'],
    [{ AI_RATE_LIMIT_MAX: '1001' }, 'AI_RATE_LIMIT_MAX'],
    [{ AI_DAILY_CAP_CATALOG_SEARCH: '0' }, 'AI_DAILY_CAP_CATALOG_SEARCH'],
    [{ AI_DAILY_CAP_LISTING_ASSISTANT: '100001' }, 'AI_DAILY_CAP_LISTING_ASSISTANT'],
    [{ AI_DAILY_CAP_RECOMMENDATIONS: '0' }, 'AI_DAILY_CAP_RECOMMENDATIONS'],
    [{ AI_DAILY_CAP_MODERATION_ASSIST: '0' }, 'AI_DAILY_CAP_MODERATION_ASSIST'],
    [{ FEATURE_AI_RECOMMENDATIONS: 'yes' }, 'FEATURE_AI_RECOMMENDATIONS'],
    [{ FEATURE_AI_MODERATION_ASSIST: '1' }, 'FEATURE_AI_MODERATION_ASSIST'],
  ];

  for (const [overrides, expectedPath] of cases) {
    const result = parseEnvConfig({ ...BASE_ENV, ...overrides });
    assert.equal(result.success, false, JSON.stringify(overrides));
    assert.ok(
      issuePaths(result).includes(expectedPath),
      `expected ${expectedPath} for ${JSON.stringify(overrides)}`,
    );
  }
});
