import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectId, type Db, type Document } from 'mongodb';
import { createServer, type Server } from 'node:http';
import express, { type RequestHandler } from 'express';
import { analyticsRangeSchema, getAdminAnalytics, getBuyerAnalytics, getSellerAnalytics } from './analytics.routes.js';
import { createAnalyticsRouter } from './analytics.routes.js';
import { errorHandler } from '../../middleware/error-handler.js';

const BUYER = new ObjectId('67d000000000000000000001');
const SELLER = new ObjectId('67d000000000000000000002');
const NOW = new Date('2026-12-24T00:00:00Z');

function database() {
  const calls: Array<{ collection: string; pipeline: Document[] }> = [];
  const db = {
    collection(name: string) {
      return {
        aggregate(pipeline: Document[]) {
          calls.push({ collection: name, pipeline });
          return { async toArray() { return []; } };
        },
        async countDocuments() { return 0; },
      };
    },
  } as unknown as Db;
  return { db, calls };
}

test('analytics filters validate order, interval and maximum date range shape', () => {
  assert.equal(analyticsRangeSchema.safeParse({ from: '2026-01-01T00:00:00Z', to: '2026-12-01T00:00:00Z', interval: 'month' }).success, true);
  assert.equal(analyticsRangeSchema.safeParse({ from: '2026-12-01T00:00:00Z', to: '2026-01-01T00:00:00Z' }).success, false);
  assert.equal(analyticsRangeSchema.safeParse({ extra: 'no' }).success, false);
  assert.equal(analyticsRangeSchema.safeParse({ interval: 'quarter' }).success, false);
});

test('buyer analytics scopes every order aggregation to buyer and verifies paid payments', async () => {
  const { db, calls } = database();
  const result = await getBuyerAnalytics(db, BUYER, { interval: 'month' }, NOW);
  assert.equal(result.summary.totalOrders, 0);
  assert.equal(result.summary.verifiedRevenue.length, 0);
  assert.equal(calls.length, 3);
  for (const call of calls) assert.deepEqual((call.pipeline[0]?.$match as Document).buyerId, BUYER);
  assert.ok(calls[1]?.pipeline.some((stage) => '$lookup' in stage));
  assert.ok(calls[1]?.pipeline.some((stage) => (stage.$match as Document | undefined)?.status === 'paid'));
  assert.equal(((calls[2]?.pipeline.at(-2)?.$group as Document)._id as Document).period !== undefined, true);
});

test('seller analytics scopes listings and sales snapshots to the authenticated seller', async () => {
  const { db, calls } = database();
  await getSellerAnalytics(db, SELLER, { interval: 'week' }, NOW);
  assert.deepEqual((calls[0]?.pipeline[0]?.$match as Document).sellerId, SELLER);
  assert.ok(calls[1]?.pipeline.some((stage) => (stage.$match as Document | undefined)?.['items.sellerId'] === SELLER.toHexString()));
  assert.ok(calls[1]?.pipeline.some((stage) => '$lookup' in stage));
});

test('admin analytics count only active role records and verify payment-backed revenue', async () => {
  const { db, calls } = database();
  const result = await getAdminAnalytics(db, { interval: 'year' }, NOW);
  assert.equal(result.summary.users, 0);
  const userMatch = calls.find((call) => call.collection === 'users')?.pipeline[0]?.$match as Document;
  assert.deepEqual(userMatch.role, { $in: ['buyer', 'seller', 'admin'] });
  assert.ok(calls.some((call) => call.collection === 'orders' && call.pipeline.some((stage) => '$lookup' in stage)));
});

test('analytics endpoints enforce buyer, seller and admin roles', async () => {
  const { db } = database();
  const authenticate: RequestHandler = (req, _res, next) => {
    const role = req.header('x-test-role');
    if (role !== 'buyer' && role !== 'seller' && role !== 'admin') {
      req.principal = undefined;
      next();
      return;
    }
    req.principal = { userId: BUYER.toHexString(), role, sessionId: new ObjectId().toHexString(), blocked: false };
    next();
  };
  const app = express();
  app.use('/analytics', createAnalyticsRouter({ getDatabase: () => db, authenticate }));
  app.use(errorHandler);
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}/analytics`;
    const cases = [
      ['/buyer', 'buyer', 200], ['/buyer', 'seller', 403],
      ['/seller', 'seller', 200], ['/seller', 'buyer', 403],
      ['/admin', 'admin', 200], ['/admin', 'seller', 403],
    ] as const;
    for (const [path, role, expected] of cases) {
      const response = await fetch(`${base}${path}`, { headers: { 'x-test-role': role } });
      assert.equal(response.status, expected, `${role} ${path}`);
    }
    const invalidRange = await fetch(`${base}/buyer?from=2026-12-01T00%3A00%3A00Z&to=2026-01-01T00%3A00%3A00Z`, { headers: { 'x-test-role': 'buyer' } });
    assert.equal(invalidRange.status, 400);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
