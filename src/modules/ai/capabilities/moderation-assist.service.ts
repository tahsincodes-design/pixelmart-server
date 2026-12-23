import { ObjectId, type Db } from 'mongodb';
import { env } from '../../../config/env.js';
import { AppError } from '../../../shared/errors.js';
import { findAdminProduct } from '../../admin-products/admin-products.repository.js';
import { findActiveCategoryForModeration } from '../../seller-products/seller-products.repository.js';
import { listActivePublicCategoryOptions } from '../../categories/categories.repository.js';
import type { AuthenticatedPrincipal } from '../../auth/middleware.js';
import { AiUnavailableError, toAiUnavailableError } from '../ai.errors.js';
import { sanitizeMultilineText, sanitizePlainText } from '../ai.guardrails.js';
import { incrementAiUsage, isAiDailyCapExceeded } from '../ai-usage.repository.js';
import { MODERATION_ASSISTANT_SYSTEM_PROMPT } from '../ai.prompts.js';
import { parseAiJsonOutput } from '../ai.validation.js';
import { moderationAssistModelOutputSchema, moderationAssistOutputSchema, type ModerationAssistOutput } from '../ai.validator.js';
import type { AiProvider } from '../provider.js';

export type ModerationAssistResult = ModerationAssistOutput;

function ensureAdmin(principal: AuthenticatedPrincipal): void {
  if (principal.blocked || principal.role !== 'admin') {
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
  }
}

export function createModerationAssistService(
  db: Db,
  provider: AiProvider | null,
  options: { dailyCap?: number; timeoutMs?: number; maxOutputChars?: number } = {},
) {
  const dailyCap = options.dailyCap ?? env.aiDailyCapModerationAssist;
  const timeoutMs = options.timeoutMs ?? env.aiTimeoutMs;
  const maxOutputChars = options.maxOutputChars ?? env.aiMaxOutputChars;
  return {
    async analyze(principal: AuthenticatedPrincipal, productId: string): Promise<ModerationAssistResult> {
      ensureAdmin(principal);
      const record = await findAdminProduct(db, new ObjectId(productId));
      if (record === null) throw new AppError(404, 'NOT_FOUND', 'The requested product was not found.');
      if (provider === null || !provider.available) throw new AiUnavailableError('unavailable');

      const usage = await incrementAiUsage(db, {
        subjectKey: `user:${principal.userId}`,
        capability: 'moderation_assist',
      });
      if (isAiDailyCapExceeded(usage, dailyCap)) {
        throw new AppError(429, 'RATE_LIMITED', 'The daily AI moderation assistance limit has been reached.');
      }

      const product = record.product;
      const activeCategory = await findActiveCategoryForModeration(db, product.categoryId);
      const allowedCategories = await listActivePublicCategoryOptions(db);
      const deliverable = product.deliverable;
      const privateDeliverableValid =
        deliverable != null &&
        typeof deliverable.storageKey === 'string' && deliverable.storageKey.length > 0 &&
        typeof deliverable.originalFilename === 'string' && deliverable.originalFilename.length > 0 &&
        typeof deliverable.mimeType === 'string' && deliverable.mimeType.length > 0 &&
        Number.isSafeInteger(deliverable.sizeBytes) && deliverable.sizeBytes > 0 &&
        deliverable.uploadedAt instanceof Date;
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('AI request timed out'));
        }, timeoutMs);
      });
      try {
        const generation = provider.generate({
          system: MODERATION_ASSISTANT_SYSTEM_PROMPT,
          user: JSON.stringify({
            task: 'advisory_listing_review',
            listing: {
              title: product.title,
              description: product.description,
              category: record.category?.name ?? 'Unavailable',
              categoryActive: activeCategory !== null,
              tags: product.tags ?? [],
              releaseNotes: product.releaseNotes ?? '',
              priceMinor: product.priceMinor,
              currency: product.currency,
              status: product.status,
              previewCount: product.previewMedia?.length ?? 0,
              privateDeliverableValid,
            },
            allowedCategories: allowedCategories.map(({ slug, name }) => ({ slug, name })),
            documentedWorkflowRequirements: [
              'Approval requires a pending, unpublished submission.',
              'Approval requires an active category, a valid listing, at least one preview image, and a valid private deliverable.',
              'The product description must describe the listing; do not claim to have inspected preview images or private files.',
            ],
          }),
          maxOutputTokens: Math.min(env.aiMaxOutputTokens, 2048),
          signal: controller.signal,
        });
        const response = await Promise.race([generation, timeout]);
        const parsed = parseAiJsonOutput(response.text, moderationAssistModelOutputSchema, { maxChars: maxOutputChars });
        const sanitized = {
          ...parsed,
          detectedIssues: parsed.detectedIssues.map((issue) => ({
            ...issue,
            evidence: sanitizePlainText(issue.evidence, 300),
            explanation: sanitizeMultilineText(issue.explanation, 400),
          })),
          missingOrInconsistentInformation: parsed.missingOrInconsistentInformation.map((item) => sanitizePlainText(item, 240)),
          suggestionExplanation: sanitizeMultilineText(parsed.suggestionExplanation, 600),
        };
        const allowedSlugs = new Set(allowedCategories.map((category) => category.slug));
        const categorySuggestions = parsed.categorySuggestions
          .filter((slug) => slug !== activeCategory?.slug && allowedSlugs.has(slug))
          .map((slug) => allowedCategories.find((category) => category.slug === slug))
          .filter((category): category is (typeof allowedCategories)[number] => category !== undefined)
          .map(({ slug, name }) => ({ slug, name }));
        return moderationAssistOutputSchema.parse({
          ...moderationAssistModelOutputSchema.parse(sanitized),
          policyConcerns: [],
          categorySuggestions,
        });
      } catch (error) {
        throw toAiUnavailableError(error);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}
