import { AiError, createAbortError, isAbortError } from '../ai.errors.js';
import type {
  AiGenerateInput,
  AiGenerateResult,
  AiProvider,
  AiProviderConfig,
  AiTokenUsage,
} from '../provider.js';

export interface OpenAICompatibleProviderOptions {
  readonly fetchImpl?: typeof fetch;
}

type OpenAICompatibleConfig = Pick<
  AiProviderConfig,
  | 'aiBaseUrl'
  | 'aiApiKey'
  | 'aiModel'
  | 'aiTimeoutMs'
  | 'aiMaxOutputTokens'
  | 'aiMaxOutputChars'
>;

interface ChatCompletionPayload {
  choices?: unknown;
  usage?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function chatCompletionsUrl(baseUrl: string): string {
  const normalized = baseUrl.replace(/\/+$/, '');
  return normalized.endsWith('/chat/completions')
    ? normalized
    : `${normalized}/chat/completions`;
}

/**
 * Gemini 3 models think by default. Their OpenAI-compatible endpoint counts
 * thinking tokens against max_tokens, and "minimal" is rejected on 3.8 Flash,
 * so send the lowest supported reasoning effort to avoid starving the JSON
 * answer. Other OpenAI-compatible models do not accept this parameter.
 */
function supportsGeminiLowReasoningEffort(model: string): boolean {
  return /^gemini-3(?:\.\d+)?(?:-|$)/i.test(model.trim());
}

function toTokenCount(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return undefined;
  return value;
}

function extractUsage(value: unknown): AiTokenUsage | undefined {
  if (!isRecord(value)) return undefined;
  const inputTokens = toTokenCount(value.prompt_tokens);
  const outputTokens = toTokenCount(value.completion_tokens);
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  };
}

function extractMessageText(payload: ChatCompletionPayload): string {
  const choices = payload.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new AiError('invalid_output', 'The AI provider returned no completion choices.');
  }
  const first = choices[0];
  if (!isRecord(first) || !isRecord(first.message)) {
    throw new AiError('invalid_output', 'The AI provider response was missing a message.');
  }
  const content = first.message.content;
  if (typeof content !== 'string' || content.trim().length === 0) {
    throw new AiError('invalid_output', 'The AI provider returned empty content.');
  }
  return content;
}

/**
 * Minimal fetch-based adapter for OpenAI-compatible chat completions.
 * The API key, base URL and model are supplied only by server environment
 * configuration; request failures never expose provider response bodies.
 */
export class OpenAICompatibleProvider implements AiProvider {
  readonly name = 'openai-compatible';
  readonly available = true;

  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly reasoningEffort: 'low' | null;
  private readonly timeoutMs: number;
  private readonly maxOutputTokens: number;
  private readonly maxOutputChars: number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    config: OpenAICompatibleConfig,
    options: OpenAICompatibleProviderOptions = {},
  ) {
    if (
      config.aiBaseUrl === undefined ||
      config.aiApiKey === undefined ||
      config.aiModel === undefined
    ) {
      throw new AiError(
        'configuration',
        'The openai-compatible provider requires AI_BASE_URL, AI_API_KEY and AI_MODEL.',
      );
    }
    this.endpoint = chatCompletionsUrl(config.aiBaseUrl);
    this.apiKey = config.aiApiKey;
    this.model = config.aiModel;
    this.reasoningEffort = supportsGeminiLowReasoningEffort(config.aiModel)
      ? 'low'
      : null;
    this.timeoutMs = config.aiTimeoutMs;
    this.maxOutputTokens = config.aiMaxOutputTokens;
    this.maxOutputChars = config.aiMaxOutputChars;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async generate(input: AiGenerateInput): Promise<AiGenerateResult> {
    if (input.signal.aborted) {
      throw createAbortError();
    }

    const controller = new AbortController();
    let timedOut = false;
    const onCallerAbort = () => controller.abort();
    input.signal.addEventListener('abort', onCallerAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: 'system', content: input.system },
            { role: 'user', content: input.user },
          ],
          max_tokens: Math.max(1, Math.min(input.maxOutputTokens, this.maxOutputTokens)),
          temperature: 0,
          response_format: { type: 'json_object' },
          ...(this.reasoningEffort !== null
            ? { reasoning_effort: this.reasoningEffort }
            : {}),
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        if (response.status === 429) {
          throw new AiError('rate_limited', 'The AI provider rate-limited the request.');
        }
        throw new AiError(
          'provider_error',
          `The AI provider returned HTTP ${response.status}.`,
        );
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new AiError('invalid_output', 'The AI provider returned a non-JSON response.');
      }
      if (!isRecord(payload)) {
        throw new AiError('invalid_output', 'The AI provider returned an invalid response.');
      }

      const text = extractMessageText(payload as ChatCompletionPayload);
      if (text.length > this.maxOutputChars) {
        throw new AiError('invalid_output', 'AI output exceeded the configured length limit.');
      }

      const usage = extractUsage((payload as ChatCompletionPayload).usage);
      return usage === undefined ? { text } : { text, usage };
    } catch (error) {
      if (error instanceof AiError) throw error;
      if (timedOut) {
        throw new AiError('timeout', 'The AI provider request timed out.');
      }
      if (isAbortError(error)) throw createAbortError();
      throw new AiError('provider_error', 'The AI provider request failed.', { cause: error });
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener('abort', onCallerAbort);
    }
  }
}
