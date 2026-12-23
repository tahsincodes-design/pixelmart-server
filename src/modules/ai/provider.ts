import type { Env } from '../../config/env.js';
import { AiError } from './ai.errors.js';
import { MockAiProvider, type MockAiProviderOptions } from './providers/mock.provider.js';
import { OpenAICompatibleProvider } from './providers/openai-compatible.provider.js';

export const AI_PROVIDER_NAMES = ['openai-compatible', 'mock'] as const;
export type AiProviderName = (typeof AI_PROVIDER_NAMES)[number];

export interface AiTokenUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface AiGenerateInput {
  system: string;
  user: string;
  maxOutputTokens: number;
  signal: AbortSignal;
}

export interface AiGenerateResult {
  text: string;
  usage?: AiTokenUsage;
}

/**
 * Provider-agnostic contract. Capability services depend only on this
 * interface; vendor HTTP details live behind adapters.
 */
export interface AiProvider {
  readonly name: string;
  readonly available: boolean;
  generate(input: AiGenerateInput): Promise<AiGenerateResult>;
}

/** Environment-driven provider settings (never sourced from requests or DB). */
export type AiProviderConfig = Pick<
  Env,
  | 'aiProvider'
  | 'aiBaseUrl'
  | 'aiApiKey'
  | 'aiModel'
  | 'aiTimeoutMs'
  | 'aiMaxOutputTokens'
  | 'aiMaxOutputChars'
  | 'isProduction'
>;

export type AiProviderAdapterFactory = (config: AiProviderConfig) => AiProvider;

export interface CreateAiProviderOptions {
  readonly adapters?: Partial<Record<AiProviderName, AiProviderAdapterFactory>>;
  readonly mockOptions?: MockAiProviderOptions;
}

/**
 * Selects a provider adapter solely from validated environment configuration.
 * Returns null when AI is unconfigured so capabilities can degrade gracefully.
 */
export function createAiProvider(
  config: AiProviderConfig,
  options: CreateAiProviderOptions = {},
): AiProvider | null {
  const providerName = config.aiProvider;
  if (providerName === undefined) return null;

  if (providerName === 'mock') {
    if (config.isProduction === true) {
      throw new AiError('configuration', 'The mock AI provider is not allowed in production.');
    }
    const adapter = options.adapters?.mock;
    return adapter !== undefined ? adapter(config) : new MockAiProvider(options.mockOptions);
  }

  if (providerName === 'openai-compatible') {
    const missing: string[] = [];
    if (config.aiBaseUrl === undefined) missing.push('AI_BASE_URL');
    if (config.aiApiKey === undefined) missing.push('AI_API_KEY');
    if (config.aiModel === undefined) missing.push('AI_MODEL');
    if (missing.length > 0) {
      throw new AiError(
        'configuration',
        `AI provider configuration is incomplete: ${missing.join(', ')}.`,
      );
    }

    const adapter = options.adapters?.[providerName];
    return adapter !== undefined ? adapter(config) : new OpenAICompatibleProvider(config);
  }

  throw new AiError('configuration', 'Unsupported AI provider configuration.');
}
