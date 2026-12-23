import type { Db, ObjectId } from 'mongodb';
import { env } from '../../../config/env.js';
import { buildPaginationMeta } from '../../../shared/http.js';
import {
  listActivePublicCategoryOptions,
} from '../../categories/categories.repository.js';
import {
  aggregatePublicProducts,
  type CatalogSort,
} from '../../catalog/catalog.repository.js';
import { toPublicProductCard } from '../../catalog/catalog.dto.js';
import { AiError, toAiError } from '../ai.errors.js';
import { stripControlCharacters, truncateText } from '../ai.guardrails.js';
import {
  buildCatalogSearchUserPrompt,
  CATALOG_SEARCH_SYSTEM_PROMPT,
} from '../ai.prompts.js';
import { parseAiJsonOutput } from '../ai.validation.js';
import {
  catalogSearchPlanSchema,
  type CatalogSearchPlan,
} from '../ai.validator.js';
import {
  catalogSearchResponseSchema,
  type CatalogSearchPlanDto,
  type CatalogSearchResponse,
} from '../ai.dto.js';
import {
  incrementAiUsage,
  isAiDailyCapExceeded,
} from '../ai-usage.repository.js';
import type {
  AiGenerateResult,
  AiProvider,
  AiTokenUsage,
} from '../provider.js';

export const CATALOG_SEARCH_DEFAULT_PAGE = 1;
export const CATALOG_SEARCH_DEFAULT_LIMIT = 24;
// Bounded plan output budget. Gemini 3 thinking tokens count toward max_tokens
// (combined with visible output), so CAP-1 keeps headroom above the tiny JSON
// plan while still honoring the AI_MAX_OUTPUT_TOKENS environment ceiling.
export const CATALOG_SEARCH_PLAN_MAX_OUTPUT_TOKENS = 2_048;
export const CATALOG_SEARCH_FALLBACK_NOTICE =
  'AI search is temporarily unavailable. Showing keyword results.';
export const CATALOG_SEARCH_CAP_FALLBACK_NOTICE =
  'AI search limit reached. Showing keyword results.';

const FALLBACK_KEYWORD_MAX_CHARS = 100;

export type CatalogSearchLogOutcome =
  | 'success'
  | 'fallback_no_provider'
  | 'fallback_cap_exceeded'
  | 'fallback_provider_error'
  | 'fallback_invalid_output';

export interface CatalogSearchLogEvent {
  readonly capability: 'catalog_search';
  readonly outcome: CatalogSearchLogOutcome;
  readonly provider: string | null;
  readonly requestId?: string;
  readonly latencyMs: number;
  readonly aiApplied: boolean;
  readonly usage?: AiTokenUsage;
}

export interface CatalogSearchServiceOptions {
  readonly provider: AiProvider | null;
  readonly dailyCap?: number;
  readonly timeoutMs?: number;
  readonly maxOutputTokens?: number;
  readonly maxOutputChars?: number;
  readonly now?: () => Date;
  readonly logger?: (event: CatalogSearchLogEvent) => void;
}

export interface CatalogSearchInput {
  readonly q: string;
  readonly subjectKey: string;
  readonly requestId?: string;
}

export interface CatalogSearchService {
  searchCatalog(input: CatalogSearchInput): Promise<CatalogSearchResponse>;
}

function defaultLogger(event: CatalogSearchLogEvent): void {
  console.info(JSON.stringify({ level: 'info', ...event }));
}

function logEvent(
  logger: (event: CatalogSearchLogEvent) => void,
  event: CatalogSearchLogEvent,
): void {
  try {
    logger(event);
  } catch {
    // Observability must never affect catalog search responses.
  }
}

/** Sanitizes an untrusted shopper query into bounded keyword search text. */
export function toKeywordFallbackQuery(q: string): string {
  const collapsed = stripControlCharacters(q).replace(/\s+/g, ' ').trim();
  const bounded = truncateText(collapsed, FALLBACK_KEYWORD_MAX_CHARS).trim();
  if (bounded.length > 0) return bounded;
  return truncateText(q.trim(), FALLBACK_KEYWORD_MAX_CHARS).trim();
}

async function generateWithTimeout(
  provider: AiProvider,
  input: {
    readonly system: string;
    readonly user: string;
    readonly maxOutputTokens: number;
  },
  timeoutMs: number,
): Promise<AiGenerateResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new AiError('timeout', 'The AI request timed out.'));
    }, timeoutMs);
  });

  try {
    return await Promise.race([
      provider.generate({
        system: input.system,
        user: input.user,
        maxOutputTokens: input.maxOutputTokens,
        signal: controller.signal,
      }),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function normalizePlan(
  plan: CatalogSearchPlan,
  categories: ReadonlyArray<{ readonly _id: ObjectId; readonly slug: string }>,
): { readonly plan: CatalogSearchPlanDto; readonly categoryId?: ObjectId } {
  let categoryId: ObjectId | undefined;
  if (plan.categorySlug !== undefined) {
    const category = categories.find((item) => item.slug === plan.categorySlug);
    if (category === undefined) {
      throw new AiError(
        'invalid_output',
        'The AI search plan referenced an unavailable category.',
      );
    }
    categoryId = category._id;
  }

  const dto: CatalogSearchPlanDto = { keywords: plan.keywords };
  if (plan.categorySlug !== undefined) dto.categorySlug = plan.categorySlug;
  if (plan.minPriceMinor !== undefined) dto.minPriceMinor = plan.minPriceMinor;
  if (plan.maxPriceMinor !== undefined) dto.maxPriceMinor = plan.maxPriceMinor;
  return categoryId === undefined ? { plan: dto } : { plan: dto, categoryId };
}

export function createCatalogSearchService(
  db: Db,
  options: CatalogSearchServiceOptions,
): CatalogSearchService {
  const dailyCap = options.dailyCap ?? env.aiDailyCapCatalogSearch;
  const timeoutMs = options.timeoutMs ?? env.aiTimeoutMs;
  const maxOutputTokens = Math.min(
    options.maxOutputTokens ?? env.aiMaxOutputTokens,
    CATALOG_SEARCH_PLAN_MAX_OUTPUT_TOKENS,
  );
  const maxOutputChars = options.maxOutputChars ?? env.aiMaxOutputChars;
  const now = options.now ?? (() => new Date());
  const logger = options.logger ?? defaultLogger;
  const provider = options.provider;

  const runKeywordFallback = async (
    q: string,
    notice: string,
  ): Promise<CatalogSearchResponse> => {
    const { rows, total } = await aggregatePublicProducts(db, {
      keyword: toKeywordFallbackQuery(q),
      keywordMode: 'substring' as const,
      sort: 'newest',
      skip: 0,
      limit: CATALOG_SEARCH_DEFAULT_LIMIT,
    });
    return catalogSearchResponseSchema.parse({
      data: rows.map(toPublicProductCard),
      meta: {
        ...buildPaginationMeta(
          CATALOG_SEARCH_DEFAULT_PAGE,
          CATALOG_SEARCH_DEFAULT_LIMIT,
          total,
        ),
        aiApplied: false,
        fallback: 'keyword',
        notice,
      },
    });
  };

  return {
    async searchCatalog(input) {
      const startedAt = Date.now();
      const baseLog = (
        outcome: CatalogSearchLogOutcome,
        aiApplied: boolean,
        usage?: AiTokenUsage,
      ): CatalogSearchLogEvent => ({
        capability: 'catalog_search',
        outcome,
        provider: provider?.name ?? null,
        ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
        latencyMs: Date.now() - startedAt,
        aiApplied,
        ...(usage !== undefined ? { usage } : {}),
      });

      if (provider === null || !provider.available) {
        logEvent(logger, baseLog('fallback_no_provider', false));
        return runKeywordFallback(input.q, CATALOG_SEARCH_FALLBACK_NOTICE);
      }

      const usageRecord = await incrementAiUsage(db, {
        subjectKey: input.subjectKey,
        capability: 'catalog_search',
        now: now(),
      });
      if (isAiDailyCapExceeded(usageRecord, dailyCap)) {
        logEvent(logger, baseLog('fallback_cap_exceeded', false));
        return runKeywordFallback(input.q, CATALOG_SEARCH_CAP_FALLBACK_NOTICE);
      }

      const categories = await listActivePublicCategoryOptions(db);
      const promptCategories = categories.map((category) => ({
        slug: category.slug,
        name: category.name,
      }));

      let plan: CatalogSearchPlanDto;
      let categoryId: ObjectId | undefined;
      let usage: AiTokenUsage | undefined;

      try {
        const result = await generateWithTimeout(
          provider,
          {
            system: CATALOG_SEARCH_SYSTEM_PROMPT,
            user: buildCatalogSearchUserPrompt({
              query: input.q,
              allowedCategories: promptCategories,
            }),
            maxOutputTokens,
          },
          timeoutMs,
        );
        usage = result.usage;
        const rawPlan = parseAiJsonOutput(
          result.text,
          catalogSearchPlanSchema,
          { maxChars: maxOutputChars },
        );
        const normalized = normalizePlan(rawPlan, categories);
        plan = normalized.plan;
        categoryId = normalized.categoryId;
      } catch (error) {
        const normalizedError = toAiError(error);
        const outcome: CatalogSearchLogOutcome =
          normalizedError.kind === 'invalid_output'
            ? 'fallback_invalid_output'
            : 'fallback_provider_error';
        logEvent(logger, baseLog(outcome, false, usage));
        return runKeywordFallback(input.q, CATALOG_SEARCH_FALLBACK_NOTICE);
      }

      const { rows, total } = await aggregatePublicProducts(db, {
        keyword: plan.keywords,
        keywordMode: 'substring' as const,
        ...(categoryId !== undefined ? { categoryId } : {}),
        ...(plan.minPriceMinor !== undefined
          ? { minPriceMinor: plan.minPriceMinor }
          : {}),
        ...(plan.maxPriceMinor !== undefined
          ? { maxPriceMinor: plan.maxPriceMinor }
          : {}),
        sort: 'newest' as CatalogSort,
        skip: 0,
        limit: CATALOG_SEARCH_DEFAULT_LIMIT,
      });

      logEvent(logger, baseLog('success', true, usage));
      return catalogSearchResponseSchema.parse({
        data: rows.map(toPublicProductCard),
        meta: {
          ...buildPaginationMeta(
            CATALOG_SEARCH_DEFAULT_PAGE,
            CATALOG_SEARCH_DEFAULT_LIMIT,
            total,
          ),
          aiApplied: true,
          fallback: null,
          plan,
        },
      });
    },
  };
}
