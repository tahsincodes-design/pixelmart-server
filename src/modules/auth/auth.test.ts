import assert from 'node:assert/strict';
import test from 'node:test';
import type { Db, MongoClient } from 'mongodb';
import { AppError } from '../../shared/errors.js';
import { createAuthResolver, type AuthInstanceFactory } from './auth.js';

test('Better Auth initializes lazily and rebinds when the database connection is replaced', () => {
  let active: { database: Db; client: MongoClient } | null = null;
  const factoryCalls: { database: Db; client: MongoClient }[] = [];

  const createAuthInstance: AuthInstanceFactory = (database, client) => {
    factoryCalls.push({ database, client });
    return {
      handler: async () => new Response(null),
    } as unknown as ReturnType<AuthInstanceFactory>;
  };

  const resolver = createAuthResolver({
    createAuthInstance,
    getDatabase: () => {
      if (active === null) {
        throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Database is unavailable.');
      }
      return active.database;
    },
    getMongoClient: () => {
      if (active === null) {
        throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Database is unavailable.');
      }
      return active.client;
    },
  });

  assert.throws(
    () => resolver.getAuth(),
    (error: unknown) => error instanceof AppError && error.statusCode === 503,
  );
  assert.throws(
    () => resolver.getAuthNodeHandler(),
    (error: unknown) => error instanceof AppError && error.statusCode === 503,
  );
  assert.equal(factoryCalls.length, 0);

  const firstDatabase = {} as Db;
  const firstClient = {} as MongoClient;
  active = { database: firstDatabase, client: firstClient };

  const firstAuth = resolver.getAuth();
  const firstHandler = resolver.getAuthNodeHandler();
  assert.equal(factoryCalls.length, 1);
  assert.equal(factoryCalls[0]?.database, firstDatabase);
  assert.equal(factoryCalls[0]?.client, firstClient);
  assert.equal(resolver.getAuth(), firstAuth);
  assert.equal(resolver.getAuthNodeHandler(), firstHandler);
  assert.equal(factoryCalls.length, 1);

  const secondDatabase = {} as Db;
  const secondClient = {} as MongoClient;
  active = { database: secondDatabase, client: secondClient };

  const secondAuth = resolver.getAuth();
  assert.notEqual(secondAuth, firstAuth);
  assert.equal(factoryCalls.length, 2);
  assert.equal(factoryCalls[1]?.database, secondDatabase);
  assert.equal(factoryCalls[1]?.client, secondClient);
  const secondHandler = resolver.getAuthNodeHandler();
  assert.notEqual(secondHandler, firstHandler);
  assert.equal(resolver.getAuthNodeHandler(), secondHandler);
});
