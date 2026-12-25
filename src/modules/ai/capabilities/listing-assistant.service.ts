import { ObjectId, type Db } from 'mongodb';
import { env } from '../../../config/env.js';
import { listActivePublicCategoryOptions } from '../../categories/categories.repository.js';
import { AiUnavailableError, toAiUnavailableError } from '../ai.errors.js';
import { sanitizePlainText, sanitizeMultilineText } from '../ai.guardrails.js';
import { incrementAiUsage, isAiDailyCapExceeded } from '../ai-usage.repository.js';
import { LISTING_ASSISTANT_SYSTEM_PROMPT } from '../ai.prompts.js';
import { parseAiJsonOutput } from '../ai.validation.js';
import { listingAssistantOutputSchema, type ListingAssistantBody, type ListingAssistantOutput } from '../ai.validator.js';
import type { AiProvider } from '../provider.js';
import { listingAssistantMultiplierForPlan } from '../../subscriptions/plans.js';

export function createListingAssistantService(db: Db, provider: AiProvider | null, dailyCap = env.aiDailyCapListingAssistant) {
  return {
    async generate(input: ListingAssistantBody & { subjectKey: string; requestId?: string }): Promise<ListingAssistantOutput> {
      if (provider === null || !provider.available) throw new AiUnavailableError('unavailable');
      const principalId = input.subjectKey.startsWith('user:') ? input.subjectKey.slice(5) : '';
      const sellerId = /^[0-9a-f]{24}$/i.test(principalId) ? new ObjectId(principalId) : null;
      const subscription = sellerId === null ? null : await db.collection('seller_subscriptions').findOne({ sellerId, status: 'active', currentPeriodEnd: { $gt: new Date() } });
      const planMultiplier = listingAssistantMultiplierForPlan(subscription?.plan);
      const entitlementCap = dailyCap * planMultiplier;
      const usage = await incrementAiUsage(db, { subjectKey: input.subjectKey, capability: 'listing_assistant' });
      if (isAiDailyCapExceeded(usage, entitlementCap)) throw new AiUnavailableError('rate_limited');
      try {
        const categories = await listActivePublicCategoryOptions(db);
        const abort = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => { abort.abort(); reject(new Error('AI request timed out')); }, env.aiTimeoutMs);
        });
        const generation = provider.generate({
          system: LISTING_ASSISTANT_SYSTEM_PROMPT,
          user: JSON.stringify({ task: 'seller_listing_draft', product: { name: input.name, category: input.category, keyFeatures: input.keyFeatures, existingDescription: input.description ?? '', tone: input.tone }, allowedCategories: categories.map(({ name, slug }) => ({ name, slug })) }),
          maxOutputTokens: Math.min(env.aiMaxOutputTokens, 2048), signal: abort.signal,
        });
        let result;
        try { result = await Promise.race([generation, timeout]); }
        finally { if (timer !== undefined) clearTimeout(timer); }
        const output = parseAiJsonOutput(result.text, listingAssistantOutputSchema, { maxChars: env.aiMaxOutputChars });
        if (output.categorySlug !== undefined && !categories.some((category) => category.slug === output.categorySlug)) {
          throw new Error('Invalid category suggestion');
        }
        return { ...output, title: sanitizePlainText(output.title, 120), description: sanitizeMultilineText(output.description, 10_000), tags: output.tags.map((tag) => sanitizePlainText(tag, 30)) };
      } catch (error) {
        throw toAiUnavailableError(error);
      }
    },
  };
}
