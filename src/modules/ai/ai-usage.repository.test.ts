import assert from 'node:assert/strict';
import test from 'node:test';
import type { Db } from 'mongodb';
import {
  AI_USAGE_COLLECTION,
  AI_USAGE_INDEX_DEFINITION,
  getUtcDayKey,
  incrementAiUsage,
  isAiDailyCapExceeded,
  readAiUsage,
} from './ai-usage.repository.js';

interface RecordedCall {
  collection: string;
  filter: Record<string, unknown>;
  update: Record<string, unknown>;
  options: Record<string, unknown>;
}

function createFakeDb(
  findOneAndUpdate: (
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options: Record<string, unknown>,
  ) => Promise<unknown>,
  findOne: (filter: Record<string, unknown>) => Promise<unknown> = async () => null,
): { db: Db; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const db = {
    collection(name: string) {
      return {
        findOneAndUpdate: async (
          filter: Record<string, unknown>,
          update: Record<string, unknown>,
          options: Record<string, unknown>,
        ) => {
          calls.push({ collection: name, filter, update, options });
          return findOneAndUpdate(filter, update, options);
        },
        findOne: async (filter: Record<string, unknown>) => {
          calls.push({ collection: name, filter, update: {}, options: {} });
          return findOne(filter);
        },
      };
    },
  } as unknown as Db;
  return { db, calls };
}

test('UTC day key rolls over exactly at UTC midnight', () => {
  assert.equal(getUtcDayKey(new Date('2026-12-22T23:59:59.999Z')), '2026-12-22');
  assert.equal(getUtcDayKey(new Date('2026-12-23T00:00:00.000Z')), '2026-12-23');
});

test('daily usage increment uses atomic upsert on subject, capability and UTC day', async () => {
  const now = new Date('2026-12-22T10:15:00.000Z');
  const stored = {
    _id: 'mongo-id',
    subjectKey: 'user:user-1',
    capability: 'catalog_search',
    day: '2026-12-22',
    count: 1,
    createdAt: now,
    updatedAt: now,
  };
  const { db, calls } = createFakeDb(async () => stored);

  const result = await incrementAiUsage(db, {
    subjectKey: 'user:user-1',
    capability: 'catalog_search',
    now,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.collection, AI_USAGE_COLLECTION);
  assert.deepEqual(calls[0]?.filter, {
    subjectKey: 'user:user-1',
    capability: 'catalog_search',
    day: '2026-12-22',
  });
  assert.deepEqual(calls[0]?.update, {
    $inc: { count: 1 },
    $setOnInsert: { createdAt: now },
    $set: { updatedAt: now },
  });
  assert.deepEqual(calls[0]?.options, {
    upsert: true,
    returnDocument: 'after',
  });
  assert.deepEqual(result, {
    subjectKey: 'user:user-1',
    capability: 'catalog_search',
    day: '2026-12-22',
    count: 1,
    createdAt: now,
    updatedAt: now,
  });
});

test('daily usage increment retries once on duplicate key and rethrows other errors', async () => {
  const now = new Date('2026-12-22T10:15:00.000Z');
  const stored = {
    subjectKey: 'ip:hash',
    capability: 'listing_assistant',
    day: '2026-12-22',
    count: 1,
    createdAt: now,
    updatedAt: now,
  };
  let attempts = 0;
  const retrying = createFakeDb(async () => {
    attempts += 1;
    if (attempts === 1) {
      throw Object.assign(new Error('duplicate key'), { code: 11_000 });
    }
    return stored;
  });
  const result = await incrementAiUsage(retrying.db, {
    subjectKey: 'ip:hash',
    capability: 'listing_assistant',
    now,
  });
  assert.equal(attempts, 2);
  assert.equal(retrying.calls.length, 2);
  assert.equal(result.count, 1);

  const failing = createFakeDb(async () => {
    throw new Error('connection lost');
  });
  await assert.rejects(
    incrementAiUsage(failing.db, {
      subjectKey: 'ip:hash',
      capability: 'listing_assistant',
      now,
    }),
    /connection lost/,
  );
  assert.equal(failing.calls.length, 1);
});

test('daily usage read maps stored counters and handles missing records', async () => {
  const now = new Date('2026-12-22T10:15:00.000Z');
  const stored = {
    subjectKey: 'user:user-1',
    capability: 'moderation_assist',
    day: '2026-12-22',
    count: 4,
    createdAt: now,
    updatedAt: now,
  };
  const found = createFakeDb(async () => null, async () => stored);
  assert.deepEqual(
    await readAiUsage(found.db, {
      subjectKey: 'user:user-1',
      capability: 'moderation_assist',
      now,
    }),
    stored,
  );

  const missing = createFakeDb(async () => null, async () => null);
  assert.equal(
    await readAiUsage(missing.db, {
      subjectKey: 'user:missing',
      capability: 'moderation_assist',
      now,
    }),
    null,
  );
});

test('daily cap comparison counts the increment that crosses the cap', () => {
  assert.equal(isAiDailyCapExceeded({ count: 1 }, 1), false);
  assert.equal(isAiDailyCapExceeded({ count: 2 }, 1), true);
  assert.equal(isAiDailyCapExceeded({ count: 100 }, 100), false);
  assert.equal(isAiDailyCapExceeded({ count: 101 }, 100), true);
});

test('ai_usage index definition matches architecture and has no TTL', () => {
  assert.equal(AI_USAGE_INDEX_DEFINITION.name, 'ai_usage_subject_capability_day_unique');
  assert.deepEqual(AI_USAGE_INDEX_DEFINITION.key, {
    subjectKey: 1,
    capability: 1,
    day: 1,
  });
  assert.equal(AI_USAGE_INDEX_DEFINITION.unique, true);
  assert.equal('expireAfterSeconds' in AI_USAGE_INDEX_DEFINITION, false);
  assert.equal(Object.isFrozen(AI_USAGE_INDEX_DEFINITION), true);
});
