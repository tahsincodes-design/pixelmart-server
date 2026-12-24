import assert from 'node:assert/strict';
import test from 'node:test';
import type { Db, MongoClient } from 'mongodb';
import { AppError } from '../shared/errors.js';
import { createDatabaseConnection } from './mongo.js';

interface FakeClientController {
  client: MongoClient;
  state: { connectCalls: number; closeCalls: number; dbNames: string[] };
}

function createFakeClient(options: {
  connect?: () => Promise<void>;
  close?: () => Promise<void>;
  database?: Db;
} = {}): FakeClientController {
  const state = { connectCalls: 0, closeCalls: 0, dbNames: [] as string[] };
  const client = {
    connect: async () => {
      state.connectCalls += 1;
      if (options.connect !== undefined) await options.connect();
    },
    db: (name: string): Db => {
      state.dbNames.push(name);
      return options.database ?? ({} as Db);
    },
    close: async () => {
      state.closeCalls += 1;
      if (options.close !== undefined) await options.close();
    },
  } as unknown as MongoClient;

  return { client, state };
}

function createFakeDatabase(
  ping: () => Promise<unknown> = async () => ({ ok: 1 }),
): Db & { pingCalls: number } {
  const database = {
    pingCalls: 0,
    command: async () => {
      database.pingCalls += 1;
      return ping();
    },
  };
  return database as unknown as Db & { pingCalls: number };
}

test('uninitialized database access fails safely without throwing on probes', async () => {
  const connection = createDatabaseConnection({
    mongodbUri: 'mongodb://127.0.0.1:27017',
    dbName: 'pixelmart_test',
  });

  assert.throws(
    () => connection.getDatabase(),
    (error: unknown) => error instanceof AppError && error.statusCode === 503,
  );
  assert.throws(
    () => connection.getMongoClient(),
    (error: unknown) => error instanceof AppError && error.statusCode === 503,
  );
  assert.equal(await connection.pingDatabase(), false);
  await connection.disconnectDatabase();
});

test('concurrent connects share one client and warm calls reuse the pool', async () => {
  const database = createFakeDatabase();
  const fake = createFakeClient({ database });
  let createCalls = 0;

  const connection = createDatabaseConnection({
    mongodbUri: 'mongodb://127.0.0.1:27017',
    dbName: 'pixelmart_test',
    createClient: () => {
      createCalls += 1;
      return fake.client;
    },
  });

  const results = await Promise.all(
    Array.from({ length: 8 }, () => connection.connectDatabase()),
  );

  assert.equal(createCalls, 1);
  assert.equal(fake.state.connectCalls, 1);
  assert.equal(fake.state.dbNames.length, 1);
  assert.equal(fake.state.dbNames[0], 'pixelmart_test');
  assert.equal(database.pingCalls, 1);
  for (const result of results) assert.equal(result, database);

  assert.equal(await connection.connectDatabase(), database);
  assert.equal(createCalls, 1);
  assert.equal(connection.getDatabase(), database);
  assert.equal(connection.getMongoClient(), fake.client);
  assert.equal(await connection.pingDatabase(), true);
  assert.equal(database.pingCalls, 2);

  await connection.disconnectDatabase();
  assert.equal(fake.state.closeCalls, 1);
});

test('failed connection is logged without secrets, cleaned up and retried on the next call', async (t) => {
  const logs: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });

  const database = createFakeDatabase();
  const failing = createFakeClient({
    connect: async () => {
      throw new Error(
        'connect ECONNREFUSED mongodb://alice:super-secret@db.example.com/app?password=leaked',
      );
    },
  });
  const succeeding = createFakeClient({ database });
  const clients = [failing.client, succeeding.client];
  let createCalls = 0;

  const connection = createDatabaseConnection({
    mongodbUri: 'mongodb://alice:super-secret@db.example.com/app?password=leaked',
    dbName: 'pixelmart_test',
    createClient: () => {
      const next = clients[createCalls];
      createCalls += 1;
      assert.ok(next !== undefined, 'unexpected extra client creation');
      return next;
    },
  });

  await assert.rejects(
    connection.connectDatabase(),
    (error: unknown) =>
      error instanceof AppError &&
      error.statusCode === 503 &&
      error.code === 'SERVICE_UNAVAILABLE' &&
      error.message === 'Database is unavailable.',
  );

  assert.equal(failing.state.connectCalls, 1);
  assert.equal(failing.state.closeCalls, 1);
  assert.throws(() => connection.getDatabase(), AppError);

  const logged = logs.join('\n');
  assert.match(logged, /MongoDB connection failed/);
  assert.match(logged, /\[redacted\]/);
  assert.doesNotMatch(logged, /super-secret/);
  assert.doesNotMatch(logged, /alice/);
  assert.doesNotMatch(logged, /leaked/);

  const retried = await connection.connectDatabase();
  assert.equal(retried, database);
  assert.equal(createCalls, 2);
  assert.equal(succeeding.state.connectCalls, 1);
  assert.equal(connection.getDatabase(), database);

  await connection.disconnectDatabase();
});

test('failed ping after connecting closes the client and allows recovery', async () => {
  const failingDatabase = createFakeDatabase(async () => {
    throw new Error('ping failed');
  });
  const healthyDatabase = createFakeDatabase();
  const failing = createFakeClient({ database: failingDatabase });
  const healthy = createFakeClient({ database: healthyDatabase });
  const clients = [failing.client, healthy.client];
  let createCalls = 0;

  const connection = createDatabaseConnection({
    mongodbUri: 'mongodb://127.0.0.1:27017',
    dbName: 'pixelmart_test',
    logError: () => undefined,
    createClient: () => {
      const next = clients[createCalls];
      createCalls += 1;
      assert.ok(next !== undefined);
      return next;
    },
  });

  await assert.rejects(connection.connectDatabase(), AppError);
  assert.equal(failing.state.closeCalls, 1);
  assert.throws(() => connection.getDatabase(), AppError);

  assert.equal(await connection.connectDatabase(), healthyDatabase);
  assert.equal(createCalls, 2);
  await connection.disconnectDatabase();
});

test('disconnect clears state, is idempotent and the next connect creates a new client', async () => {
  const firstDatabase = createFakeDatabase();
  const secondDatabase = createFakeDatabase();
  const first = createFakeClient({ database: firstDatabase });
  const second = createFakeClient({ database: secondDatabase });
  const clients = [first.client, second.client];
  let createCalls = 0;

  const connection = createDatabaseConnection({
    mongodbUri: 'mongodb://127.0.0.1:27017',
    dbName: 'pixelmart_test',
    createClient: () => {
      const next = clients[createCalls];
      createCalls += 1;
      assert.ok(next !== undefined);
      return next;
    },
  });

  assert.equal(await connection.connectDatabase(), firstDatabase);
  await connection.disconnectDatabase();
  await connection.disconnectDatabase();

  assert.equal(first.state.closeCalls, 1);
  assert.throws(() => connection.getDatabase(), AppError);
  assert.throws(() => connection.getMongoClient(), AppError);
  assert.equal(await connection.pingDatabase(), false);

  assert.equal(await connection.connectDatabase(), secondDatabase);
  assert.equal(createCalls, 2);
  assert.equal(connection.getDatabase(), secondDatabase);
  await connection.disconnectDatabase();
  assert.equal(second.state.closeCalls, 1);
});

test('disconnect during an in-flight connect discards the late connection', async () => {
  const database = createFakeDatabase();
  let releaseConnect!: () => void;
  const connectGate = new Promise<void>((resolve) => {
    releaseConnect = resolve;
  });
  const fake = createFakeClient({
    database,
    connect: () => connectGate,
  });

  const connection = createDatabaseConnection({
    mongodbUri: 'mongodb://127.0.0.1:27017',
    dbName: 'pixelmart_test',
    logError: () => undefined,
    createClient: () => fake.client,
  });

  const pending = connection.connectDatabase();
  await connection.disconnectDatabase();
  releaseConnect();

  await assert.rejects(pending, AppError);
  assert.equal(fake.state.closeCalls, 1);
  assert.throws(() => connection.getDatabase(), AppError);
});
