import { AiError, createAbortError } from '../ai.errors.js';
import type { AiGenerateInput, AiGenerateResult, AiProvider, AiTokenUsage } from '../provider.js';

export interface MockAiTextResponse {
  readonly text: string;
  readonly usage?: AiTokenUsage;
  readonly delayMs?: number;
}

export interface MockAiErrorResponse {
  readonly error: Error;
  readonly delayMs?: number;
}

export type MockAiResponse = MockAiTextResponse | MockAiErrorResponse;

export interface MockAiProviderOptions {
  readonly available?: boolean;
  readonly responses?: readonly MockAiResponse[];
  readonly defaultText?: string;
}

const DEFAULT_MOCK_TEXT = '{}';

function waitForDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs <= 0) return Promise.resolve();
  if (signal.aborted) return Promise.reject(createAbortError());

  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Deterministic provider used by unit tests and local development. It never
 * performs network I/O and returns scripted responses. Production use is
 * rejected by environment validation and the provider factory.
 */
export class MockAiProvider implements AiProvider {
  readonly name = 'mock';
  readonly available: boolean;
  readonly calls: AiGenerateInput[] = [];

  private readonly responses: MockAiResponse[];
  private readonly defaultText: string;

  constructor(options: MockAiProviderOptions = {}) {
    this.available = options.available ?? true;
    this.responses = [...(options.responses ?? [])];
    this.defaultText = options.defaultText ?? DEFAULT_MOCK_TEXT;
  }

  get callCount(): number {
    return this.calls.length;
  }

  enqueue(...responses: readonly MockAiResponse[]): void {
    this.responses.push(...responses);
  }

  async generate(input: AiGenerateInput): Promise<AiGenerateResult> {
    this.calls.push(input);

    if (!this.available) {
      throw new AiError('unavailable', 'Mock AI provider is unavailable.');
    }
    if (input.signal.aborted) {
      throw createAbortError();
    }

    const response = this.responses.shift() ?? { text: this.defaultText };
    if (response.delayMs !== undefined) {
      await waitForDelay(response.delayMs, input.signal);
    }
    if (input.signal.aborted) {
      throw createAbortError();
    }
    if ('error' in response) {
      throw response.error;
    }

    return response.usage === undefined
      ? { text: response.text }
      : { text: response.text, usage: response.usage };
  }
}
