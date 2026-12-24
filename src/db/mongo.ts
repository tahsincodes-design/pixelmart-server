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

export interface DatabaseConnection {
  connectDatabase: () => Promise<Db>;
  getMongoClient: () => MongoClient;
  getDatabase: () => Db;
  pingDatabase: () => Promise<boolean>;
  disconnectDatabase: () => Promise<void>;
}

export interface DatabaseConnectionDependencies {
  mongodbUri: string;
  dbName: string;
  createClient?: (uri: string, options: MongoClientOptions) => MongoClient;
  logError?: (message: string, error: unknown) => void;
  pingTimeoutMs?: number;
}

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
 * Creates an isolated MongoDB connection lifecycle manager. Production uses a
 * single module-scoped instance so warm serverless invocations and concurrent
 * requests share one MongoClient pool.
 */
export function createDatabaseConnection(
  dependencies: DatabaseConnectionDependencies,
): DatabaseConnection {
  const createClient =
    dependencies.createClient ??
    ((uri: string, options: MongoClientOptions) => new MongoClient(uri, options));
  const logError = dependencies.logError ?? logDatabaseError;
  const pingTimeoutMs = dependencies.pingTimeoutMs ?? PING_TIMEOUT_MS;

  let mongoClient: MongoClient | null = null;
  let database: Db | null = null;
  let connectPromise: Promise<Db> | null = null;
  let lifecycle = 0;

  /**
   * Establishes the single reusable MongoClient pool and verifies connectivity.
   * Concurrent callers share the pending connection attempt.
   */
  async function connectDatabase(): Promise<Db> {
    if (database !== null) return database;
    if (connectPromise !== null) return connectPromise;

    const attemptLifecycle = lifecycle;
    const pending = (async (): Promise<Db> => {
      let nextClient: MongoClient | null = null;
      let cancelled = false;

      try {
        nextClient = createClient(dependencies.mongodbUri, MONGO_CLIENT_OPTIONS);
        await nextClient.connect();

        const nextDatabase = nextClient.db(dependencies.dbName);
        await nextDatabase.command({ ping: 1 }, { timeoutMS: pingTimeoutMs });

        // A graceful disconnect happened while this attempt was in flight.
        if (attemptLifecycle !== lifecycle) {
          cancelled = true;
          throw databaseUnavailableError();
        }

        mongoClient = nextClient;
        database = nextDatabase;
        return nextDatabase;
      } catch (error) {
        if (!cancelled) logError('MongoDB connection failed', error);

        if (nextClient !== null) {
          try {
            await nextClient.close();
          } catch (closeError) {
            logError('Failed to close MongoDB client after connection failure', closeError);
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
  function getMongoClient(): MongoClient {
    if (mongoClient === null) throw databaseUnavailableError();
    return mongoClient;
  }

  /** Centralized access to the configured application database. */
  function getDatabase(): Db {
    if (database === null) throw databaseUnavailableError();
    return database;
  }

  /** Readiness probe: verifies the database responds to a lightweight ping. */
  async function pingDatabase(): Promise<boolean> {
    const currentDatabase = database;
    if (currentDatabase === null) return false;

    try {
      await currentDatabase.command({ ping: 1 }, { timeoutMS: pingTimeoutMs });
      return true;
    } catch (error) {
      logError('MongoDB readiness ping failed', error);
      return false;
    }
  }

  /** Closes the connection pool during graceful shutdown. Idempotent. */
  async function disconnectDatabase(): Promise<void> {
    lifecycle += 1;
    const activeClient = mongoClient;
    mongoClient = null;
    database = null;

    if (activeClient === null) return;

    try {
      await activeClient.close();
    } catch (error) {
      logError('Failed to close MongoDB client', error);
      throw databaseUnavailableError();
    }
  }

  return {
    connectDatabase,
    getMongoClient,
    getDatabase,
    pingDatabase,
    disconnectDatabase,
  };
}

const defaultConnection = createDatabaseConnection({
  mongodbUri: env.mongodbUri,
  dbName: env.dbName,
});

export const connectDatabase = defaultConnection.connectDatabase;
export const getMongoClient = defaultConnection.getMongoClient;
export const getDatabase = defaultConnection.getDatabase;
export const pingDatabase = defaultConnection.pingDatabase;
export const disconnectDatabase = defaultConnection.disconnectDatabase;
