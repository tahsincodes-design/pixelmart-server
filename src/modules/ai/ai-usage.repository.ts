import { MongoServerError, type Db, type Document } from 'mongodb';

export const AI_CAPABILITIES = [
  'catalog_search',
  'listing_assistant',
  'recommendations',
  'moderation_assist',
] as const;
export type AiCapability = (typeof AI_CAPABILITIES)[number];

export const AI_USAGE_COLLECTION = 'ai_usage';

export interface AiUsageRecord {
  subjectKey: string;
  capability: AiCapability;
  day: string;
  count: number;
  createdAt: Date;
  updatedAt: Date;
}

interface AiUsageDocument extends AiUsageRecord, Document {}

export interface IncrementAiUsageInput {
  readonly subjectKey: string;
  readonly capability: AiCapability;
  readonly now?: Date;
}

export interface ReadAiUsageInput {
  readonly subjectKey: string;
  readonly capability: AiCapability;
  readonly now?: Date;
}

/**
 * Proposed unique index for ai_usage. Exported for the future reconciled index
 * module; this step does not create it or modify shared database indexes.
 * No TTL/retention index is defined because retention is not yet approved.
 */
export const AI_USAGE_INDEX_DEFINITION = Object.freeze({
  name: 'ai_usage_subject_capability_day_unique',
  key: Object.freeze({ subjectKey: 1, capability: 1, day: 1 }),
  unique: true,
});

/** UTC calendar-day key used for daily caps (YYYY-MM-DD). */
export function getUtcDayKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function isDuplicateKeyError(error: unknown): boolean {
  if (error instanceof MongoServerError && error.code === 11_000) return true;
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 11_000
  );
}

function toRecord(document: AiUsageDocument): AiUsageRecord {
  return {
    subjectKey: document.subjectKey,
    capability: document.capability,
    day: document.day,
    count: document.count,
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
  };
}

/**
 * Atomically increments the daily usage counter for a subject/capability/day.
 * A duplicate-key race on the first upsert of a new counter is retried once.
 */
export async function incrementAiUsage(
  db: Db,
  input: IncrementAiUsageInput,
): Promise<AiUsageRecord> {
  const now = input.now ?? new Date();
  const day = getUtcDayKey(now);
  const collection = db.collection<AiUsageDocument>(AI_USAGE_COLLECTION);
  const filter = {
    subjectKey: input.subjectKey,
    capability: input.capability,
    day,
  };
  const update = {
    $inc: { count: 1 },
    $setOnInsert: { createdAt: now },
    $set: { updatedAt: now },
  };

  const runUpsert = () =>
    collection.findOneAndUpdate(filter, update, {
      upsert: true,
      returnDocument: 'after',
    });

  let document: AiUsageDocument | null;
  try {
    document = await runUpsert();
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    document = await runUpsert();
  }

  if (document === null) {
    throw new Error('AI usage increment did not return a document.');
  }
  return toRecord(document);
}

export async function readAiUsage(
  db: Db,
  input: ReadAiUsageInput,
): Promise<AiUsageRecord | null> {
  const now = input.now ?? new Date();
  const day = getUtcDayKey(now);
  const document = await db
    .collection<AiUsageDocument>(AI_USAGE_COLLECTION)
    .findOne({
      subjectKey: input.subjectKey,
      capability: input.capability,
      day,
    });
  return document === null ? null : toRecord(document);
}

/** Over-cap is determined from the post-increment count returned by MongoDB. */
export function isAiDailyCapExceeded(
  usage: Pick<AiUsageRecord, 'count'>,
  dailyCap: number,
): boolean {
  return usage.count > dailyCap;
}
