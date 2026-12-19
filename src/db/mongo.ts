import { MongoClient, type Db, type MongoClientOptions } from 'mongodb';
import { env } from '../config/env.js';
import { AppError } from '../shared/errors.js';

const MONGO_CLIENT_OPTIONS: MongoClientOptions = {
  appName: 'pixelmart-server',
  maxPoolSize: 20,
  minPoolSize: 0,
  maxIdleTimeMS: 60_000,
  connectTimeoutMS: 10_000,
  serverSelectionTimeoutMS: 10_000,
};

const PING_TIMEOUT_MS = 2_000;
const MONGODB_URI_PATTERN = /mongodb(?:\+srv)?:\/\/[^\s"'<>]+/gi;
const PASSWORD_PATTERN = /(password=)[^&\s"'<>]+/gi;

interface SafeErrorSummary {
  name: string;
  code?: string | number;
  message: string;
}

let mongoClient: MongoClient | null = null;
let database: Db | null = null;
let connectPromise: Promise<Db> | null = null;

function databaseUnavailableError(): AppError {
  return new AppError(503, 'SERVICE_UNAVAILABLE', 'Database is unavailable.');
}

function errorCode(error: Error): string | number | undefined {
  if ('code' in error) {
    const code: unknown = (error as { code?: unknown }).code;
    if (typeof code === 'string' || typeof code === 'number') return code;
  }
  return undefined;
}

/**
 * Produces a log-safe summary without connection strings, credentials or
 * arbitrary driver objects.
 */
function summarizeDatabaseError(error: unknown): SafeErrorSummary {
  if (!(error instanceof Error)) {
    return { name: 'UnknownError', message: 'Non-error value thrown' };
  }

  const message = error.message
    .replace(MONGODB_URI_PATTERN, 'mongodb://[redacted]')
    .replace(PASSWORD_PATTERN, '$1[redacted]');
  const code = errorCode(error);

  return {
    name: error.name,
    ...(code !== undefined ? { code } : {}),
    message,
  };
}

function logDatabaseError(message: string, error: unknown): void {
  console.error(
    JSON.stringify({
      level: 'error',
      component: 'database',
      message,
      error: summarizeDatabaseError(error),
    }),
  );
}

/**
 * Establishes the single reusable MongoClient pool and verifies connectivity.
 * Concurrent callers share the pending connection attempt.
 */
export async function connectDatabase(): Promise<Db> {
  if (database !== null) return database;
  if (connectPromise !== null) return connectPromise;

  const pending = (async (): Promise<Db> => {
    let nextClient: MongoClient | null = null;

    try {
      nextClient = new MongoClient(env.mongodbUri, MONGO_CLIENT_OPTIONS);
      await nextClient.connect();

      const nextDatabase = nextClient.db(env.dbName);
      await nextDatabase.command({ ping: 1 }, { timeoutMS: PING_TIMEOUT_MS });

      mongoClient = nextClient;
      database = nextDatabase;
      return nextDatabase;
    } catch (error) {
      logDatabaseError('MongoDB connection failed', error);

      if (nextClient !== null) {
        try {
          await nextClient.close();
        } catch (closeError) {
          logDatabaseError('Failed to close MongoDB client after connection failure', closeError);
        }
      }

      throw databaseUnavailableError();
    }
  })();

  connectPromise = pending;

  try {
    return await pending;
  } finally {
    if (connectPromise === pending) connectPromise = null;
  }
}

/** Returns the shared MongoClient for adapters that require the same pool. */
export function getMongoClient(): MongoClient {
  if (mongoClient === null) throw databaseUnavailableError();
  return mongoClient;
}

/** Centralized access to the configured application database. */
export function getDatabase(): Db {
  if (database === null) throw databaseUnavailableError();
  return database;
}

/** Readiness probe: verifies the database responds to a lightweight ping. */
export async function pingDatabase(): Promise<boolean> {
  const currentDatabase = database;
  if (currentDatabase === null) return false;

  try {
    await currentDatabase.command({ ping: 1 }, { timeoutMS: PING_TIMEOUT_MS });
    return true;
  } catch (error) {
    logDatabaseError('MongoDB readiness ping failed', error);
    return false;
  }
}

/** Closes the connection pool during graceful shutdown. Idempotent. */
export async function disconnectDatabase(): Promise<void> {
  const activeClient = mongoClient;
  mongoClient = null;
  database = null;

  if (activeClient === null) return;

  try {
    await activeClient.close();
  } catch (error) {
    logDatabaseError('Failed to close MongoDB client', error);
    throw databaseUnavailableError();
  }
}
