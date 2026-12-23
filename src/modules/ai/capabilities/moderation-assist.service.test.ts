import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectId, type Db } from 'mongodb';
import type { AuthenticatedPrincipal } from '../../auth/middleware.js';
import type { SellerProductDocument } from '../../seller-products/seller-products.repository.js';
import { MockAiProvider } from '../providers/mock.provider.js';
import { createModerationAssistService } from './moderation-assist.service.js';

const admin: AuthenticatedPrincipal = { userId: '67a000000000000000000001', role: 'admin', sessionId: 's1', blocked: false };
const productId = new ObjectId('67b000000000000000000001');
const categoryId = new ObjectId('67c000000000000000000001');
const product: SellerProductDocument = {
  _id: productId, sellerId: new ObjectId('67a000000000000000000002'), categoryId,
  title: 'Interface Kit', slug: 'interface-kit', description: 'A complete interface kit for product teams.',
  tags: ['UI', 'templates'], priceMinor: 1200, currency: 'USD', previewMedia: [],
  deliverable: { storageKey: 'private/key', originalFilename: 'kit.zip', mimeType: 'application/zip', sizeBytes: 100, uploadedAt: new Date() },
  status: 'pending_review', published: false,
  moderation: { submittedAt: new Date(), reviewedBy: null, reviewedAt: null, reason: null, unpublishedBy: null, unpublishedAt: null, unpublishReason: null },
  releaseNotes: '', currentVersion: 0, versionHistory: [], createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
};

function fakeDb(options: { product?: SellerProductDocument | null; usageCount?: number } = {}) {
  let current = options.product === undefined ? { ...product } : options.product;
  let count = options.usageCount ?? 0;
  const db = {
    collection(name: string) {
      if (name === 'products') return { findOne: async () => current };
      if (name === 'categories') return {
        findOne: async (filter: Record<string, unknown>) => filter.active === true ? { name: 'UI Kits', slug: 'ui-kits' } : null,
        find: () => ({ sort() { return this; }, toArray: async () => [
          { _id: categoryId, name: 'UI Kits', slug: 'ui-kits' },
          { _id: new ObjectId('67c000000000000000000002'), name: 'Graphics', slug: 'graphics' },
        ] }),
      };
      if (name === 'users') return { find: () => ({ toArray: async () => [] }) };
      if (name === 'ai_usage') return { findOneAndUpdate: async (filter: Record<string, unknown>) => ({
        _id: 'usage', subjectKey: filter.subjectKey, capability: filter.capability, day: filter.day,
        count: ++count, createdAt: new Date(), updatedAt: new Date(),
      }) };
      throw new Error(`Unexpected collection ${name}`);
    },
  } as unknown as Db;
  return { db, current: () => current, usageCount: () => count };
}

const validOutput = JSON.stringify({
  riskLevel: 'medium',
  detectedIssues: [{ kind: 'quality_concern', evidence: 'No preview images are attached.', explanation: 'The listing has no visual preview.' }],
  missingOrInconsistentInformation: ['A preview image is missing.'],
  suggestedAction: 'request_changes',
  suggestionExplanation: 'Ask the seller to add a preview image before review.',
});

test('moderation assist is admin-only and does not write product or moderation state', async () => {
  const fake = fakeDb();
  const provider = new MockAiProvider({ defaultText: validOutput });
  const before = JSON.stringify(fake.current());
  const service = createModerationAssistService(fake.db, provider);
  await assert.rejects(service.analyze({ ...admin, role: 'seller' }, productId.toHexString()), (error: { statusCode?: number }) => error.statusCode === 403);
  const result = await service.analyze(admin, productId.toHexString());
  assert.equal(result.suggestedAction, 'request_changes');
  assert.deepEqual(result.policyConcerns, []);
  assert.equal(JSON.stringify(fake.current()), before);
});

test('missing products return 404 without calling the provider', async () => {
  const provider = new MockAiProvider({ defaultText: validOutput });
  const service = createModerationAssistService(fakeDb({ product: null }).db, provider);
  await assert.rejects(service.analyze(admin, productId.toHexString()), (error: { statusCode?: number }) => error.statusCode === 404);
  assert.equal(provider.callCount, 0);
});

test('validates and sanitizes AI output while passing safe listing metadata', async () => {
  const unsafe = JSON.stringify({
    riskLevel: 'low', detectedIssues: [{ kind: 'quality_concern', evidence: '<b>Clear title</b>', explanation: 'Looks\u0007 clear.' }],
    missingOrInconsistentInformation: [], suggestedAction: 'approve', suggestionExplanation: 'No material issue found.',
  });
  const provider = new MockAiProvider({ defaultText: unsafe });
  const result = await createModerationAssistService(fakeDb().db, provider).analyze(admin, productId.toHexString());
  assert.equal(result.detectedIssues[0]?.evidence, 'Clear title');
  assert.equal(result.detectedIssues[0]?.explanation, 'Looks clear.');
  assert.equal(result.policyConcerns.length, 0);
  assert.match(provider.calls[0]?.user ?? '', /"tags":\["UI","templates"\]/);
  assert.match(provider.calls[0]?.user ?? '', /"categoryActive":true/);
  assert.match(provider.calls[0]?.user ?? '', /"privateDeliverableValid":true/);
  assert.doesNotMatch(provider.calls[0]?.user ?? '', /private\/key|sellerId/);
});

test('category suggestions are restricted to active server categories and never change product data', async () => {
  const provider = new MockAiProvider({ defaultText: JSON.stringify({
    riskLevel: 'low', detectedIssues: [], missingOrInconsistentInformation: [],
    suggestedAction: 'approve', suggestionExplanation: 'The listing is complete.',
    categorySuggestions: ['graphics', 'not-a-category', 'ui-kits'],
  }) });
  const fake = fakeDb();
  const before = JSON.stringify(fake.current());
  const result = await createModerationAssistService(fake.db, provider).analyze(admin, productId.toHexString());
  assert.deepEqual(result.categorySuggestions, [{ slug: 'graphics', name: 'Graphics' }]);
  assert.match(provider.calls[0]?.user ?? '', /"allowedCategories"/);
  assert.equal(JSON.stringify(fake.current()), before);
});

test('invalid model output and provider errors become safe unavailable errors', async () => {
  const invalid = new MockAiProvider({ defaultText: '{"riskLevel":"extreme"}' });
  await assert.rejects(createModerationAssistService(fakeDb().db, invalid).analyze(admin, productId.toHexString()), (error: { statusCode?: number; code?: string }) => error.statusCode === 503 && error.code === 'AI_UNAVAILABLE');
  const failing = new MockAiProvider({ responses: [{ error: new Error('secret provider response') }] });
  await assert.rejects(createModerationAssistService(fakeDb().db, failing).analyze(admin, productId.toHexString()), (error: Error) => error.message === 'AI services are temporarily unavailable.');
});

test('unavailable providers and daily usage limits do not call the provider', async () => {
  const unavailable = new MockAiProvider({ available: false });
  await assert.rejects(createModerationAssistService(fakeDb().db, unavailable).analyze(admin, productId.toHexString()), (error: { statusCode?: number }) => error.statusCode === 503);
  const provider = new MockAiProvider({ defaultText: validOutput });
  const fake = fakeDb();
  const service = createModerationAssistService(fake.db, provider, { dailyCap: 1 });
  await service.analyze(admin, productId.toHexString());
  await assert.rejects(service.analyze(admin, productId.toHexString()), (error: { statusCode?: number }) => error.statusCode === 429);
  assert.equal(provider.callCount, 1);
  assert.equal(fake.usageCount(), 2);
});
