import { connectDatabase, disconnectDatabase } from '../src/db/mongo.js';

const INDEX_NAME = 'payments_stripe_session_unique';

function isSessionKey(key: Record<string, unknown> | undefined): boolean {
  const entries = Object.entries(key ?? {});
  return (
    entries.length === 1 &&
    entries[0]?.[0] === 'stripeSessionId' &&
    entries[0]?.[1] === 1
  );
}

async function main(): Promise<void> {
  if (!process.argv.includes('--confirm')) {
    throw new Error(
      'Pass --confirm after stopping API instances to migrate the Stripe session index.',
    );
  }

  const db = await connectDatabase();
  const payments = db.collection('payments');

  try {
    const indexes = await payments.indexes();
    const current = indexes.find((index) => index.name === INDEX_NAME);

    if (!current) {
      await payments.createIndex(
        { stripeSessionId: 1 },
        { name: INDEX_NAME, unique: true, sparse: true },
      );
      console.log('Created the sparse unique Stripe session index.');
      return;
    }

    if (
      isSessionKey(current.key) &&
      current.unique === true &&
      current.sparse === true &&
      current.partialFilterExpression === undefined
    ) {
      console.log('The sparse unique Stripe session index is already current.');
      return;
    }

    if (
      !isSessionKey(current.key) ||
      current.unique !== true ||
      current.sparse === true ||
      current.partialFilterExpression !== undefined
    ) {
      throw new Error(
        `Refusing to replace unexpected index definition "${INDEX_NAME}".`,
      );
    }

    await payments.dropIndex(INDEX_NAME);
    try {
      await payments.createIndex(
        { stripeSessionId: 1 },
        { name: INDEX_NAME, unique: true, sparse: true },
      );
    } catch (migrationError) {
      try {
        await payments.createIndex(
          { stripeSessionId: 1 },
          { name: INDEX_NAME, unique: true },
        );
      } catch {
        throw new Error(
          'Stripe session index migration and rollback failed; restore the prior index before restarting the API.',
        );
      }
      throw migrationError;
    }

    console.log('Migrated the Stripe session index to sparse unique.');
  } finally {
    try {
      await disconnectDatabase();
    } catch {
      process.exitCode = 1;
    }
  }
}

try {
  await main();
} catch (error) {
  const name = error instanceof Error ? error.name : 'UnknownError';
  console.error(`Stripe session index migration failed (${name}).`);
  process.exitCode = 1;
}
