import { connectDatabase, disconnectDatabase } from '../src/db/mongo.js';
import { ensureIndexes } from '../src/db/indexes.js';

const MONGODB_URI_PATTERN = /mongodb(?:\+srv)?:\/\/[^\s"'<>]+/gi;
const PASSWORD_PATTERN = /(password=)[^&\s"'<>]+/gi;

function safeErrorSummary(error: unknown): {
  name: string;
  code?: string | number;
  message: string;
} {
  if (!(error instanceof Error)) {
    return { name: 'UnknownError', message: 'Non-error value thrown' };
  }

  const message = error.message
    .replace(MONGODB_URI_PATTERN, 'mongodb://[redacted]')
    .replace(PASSWORD_PATTERN, '$1[redacted]');

  const rawCode: unknown = (error as { code?: unknown }).code;
  const code =
    typeof rawCode === 'string' || typeof rawCode === 'number'
      ? rawCode
      : undefined;

  return {
    name: error.name,
    ...(code !== undefined ? { code } : {}),
    message,
  };
}

async function main(): Promise<void> {
  try {
    const db = await connectDatabase();
    const result = await ensureIndexes(db);

    console.log(
      JSON.stringify({
        level: 'info',
        component: 'ensure-indexes',
        message: 'Business indexes ensured.',
        collections: result.collections,
        created: result.created,
        unchanged: result.unchanged,
        skippedExistingEquivalent: result.skippedExistingEquivalent,
      }),
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        level: 'error',
        component: 'ensure-indexes',
        message: 'Business index initialization failed.',
        error: safeErrorSummary(error),
      }),
    );
    process.exitCode = 1;
  } finally {
    try {
      await disconnectDatabase();
    } catch {
      // disconnectDatabase already logs a safe error summary.
      process.exitCode = 1;
    }
  }
}

await main();
