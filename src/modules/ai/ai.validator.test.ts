import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CATALOG_SEARCH_PLAN_MAX_KEYWORDS_CHARS,
  catalogSearchBodySchema,
  catalogSearchPlanSchema,
  createCatalogSearchBodySchema,
  listingAssistantBodySchema,
  listingAssistantOutputSchema,
} from './ai.validator.js';

test('listing assistant validates seller input and sanitized draft output contracts', () => {
  const input = listingAssistantBodySchema.parse({ name: 'Useful UI Kit', category: 'UI Kits', keyFeatures: ['Figma components'], tone: 'professional' });
  assert.equal(input.tone, 'professional');
  assert.equal(listingAssistantBodySchema.safeParse({ ...input, extra: true }).success, false);
  assert.equal(listingAssistantBodySchema.safeParse({ ...input, name: '<script>x</script>' }).success, false);
  assert.equal(listingAssistantOutputSchema.safeParse({ title: 'Useful UI Kit', description: 'A complete kit for design.', tags: ['figma'], categorySlug: 'ui-kits' }).success, true);
  assert.equal(listingAssistantOutputSchema.safeParse({ title: '<b>Bad</b>', description: 'A complete kit for design.', tags: ['figma'] }).success, false);
});

test('catalog search body trims valid queries and rejects malformed shapes', () => {
  assert.deepEqual(catalogSearchBodySchema.parse({ q: '  logo templates under $20  ' }), {
    q: 'logo templates under $20',
  });

  const limited = createCatalogSearchBodySchema(20);
  assert.equal(limited.parse({ q: '  short query  ' }).q, 'short query');
  assert.equal(limited.safeParse({ q: 'x'.repeat(21) }).success, false);

  const invalid: unknown[] = [
    undefined,
    null,
    {},
    { q: '' },
    { q: '   ' },
    { q: 123 },
    { q: ['ui kit'] },
    { q: 'ui kit', extra: true },
    { q: 'ui kit', category: 'ui-kits' },
    { q: 'x'.repeat(501) },
    { q: 'bad\u0000query' },
  ];

  for (const input of invalid) {
    assert.equal(
      catalogSearchBodySchema.safeParse(input).success,
      false,
      `expected invalid body: ${JSON.stringify(input)}`,
    );
  }
});

test('catalog search plan accepts valid keyword, category and budget plans', () => {
  assert.deepEqual(catalogSearchPlanSchema.parse({ keywords: '  ui   kit  ' }), {
    keywords: 'ui kit',
  });
  assert.deepEqual(
    catalogSearchPlanSchema.parse({
      keywords: 'cheap logo templates',
      categorySlug: 'templates',
      maxPriceMinor: 2000,
    }),
    {
      keywords: 'cheap logo templates',
      categorySlug: 'templates',
      maxPriceMinor: 2000,
    },
  );
  assert.deepEqual(
    catalogSearchPlanSchema.parse({
      keywords: "C++ audio presets",
      categorySlug: null,
      minPriceMinor: 0,
      maxPriceMinor: 2_147_483_647,
    }),
    {
      keywords: 'C++ audio presets',
      categorySlug: undefined,
      minPriceMinor: 0,
      maxPriceMinor: 2_147_483_647,
    },
  );
});

test('catalog search plan rejects operators, unsafe text, bad prices and extra fields', () => {
  const invalid: unknown[] = [
    {},
    { keywords: '' },
    { keywords: '   ' },
    { keywords: 'x'.repeat(CATALOG_SEARCH_PLAN_MAX_KEYWORDS_CHARS + 1) },
    { keywords: '$where: 1' },
    { keywords: 'ui $gt kit' },
    { keywords: '<script>alert(1)</script>' },
    { keywords: 'ui\u0000kit' },
    { keywords: 'ui kit', categorySlug: 'UI-Kits' },
    { keywords: 'ui kit', categorySlug: 'bad slug' },
    { keywords: 'ui kit', categorySlug: '' },
    { keywords: 'ui kit', categorySlug: 5 },
    { keywords: 'ui kit', minPriceMinor: -1 },
    { keywords: 'ui kit', maxPriceMinor: 2_147_483_648 },
    { keywords: 'ui kit', minPriceMinor: 10.5 },
    { keywords: 'ui kit', maxPriceMinor: '2000' },
    { keywords: 'ui kit', minPriceMinor: 2000, maxPriceMinor: 1000 },
    { keywords: 'ui kit', extra: true },
    { keywords: 'ui kit', $where: '1' },
  ];

  for (const input of invalid) {
    assert.equal(
      catalogSearchPlanSchema.safeParse(input).success,
      false,
      `expected invalid plan: ${JSON.stringify(input)}`,
    );
  }
});
