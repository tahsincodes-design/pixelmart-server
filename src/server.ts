import { createApp } from './app.js';
import { env } from './config/env.js';
import { connectDatabase, disconnectDatabase } from './db/mongo.js';
import { AppError } from './shared/errors.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

async function start(): Promise<void> {
  // Initialize the database connection before accepting HTTP requests.
  await connectDatabase();

  const app = createApp();

  const server = app.listen(env.port, () => {
    console.log(`pixelmart-server listening on port ${env.port} (${env.nodeEnv})`);
  });

  let shuttingDown = false;

  function shutdown(signal: NodeJS.Signals): void {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received; shutting down pixelmart-server`);

    // Do not hang forever on stuck connections.
    const forceExitTimer = setTimeout(() => {
      console.error('Graceful shutdown timed out; forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExitTimer.unref();

    server.close((error) => {
      clearTimeout(forceExitTimer);

      void (async () => {
        let exitCode = 0;

        if (error) {
          console.error(
            JSON.stringify({
              level: 'error',
              component: 'server',
              message: 'Error while closing HTTP server',
              error: { name: error.name, message: error.message },
            }),
          );
          exitCode = 1;
        }

        try {
          await disconnectDatabase();
        } catch {
          // disconnectDatabase already logged a safe error summary.
          exitCode = 1;
        }

        process.exit(exitCode);
      })();
    });
  }

  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
}

start().catch((error: unknown) => {
  const safeError =
    error instanceof AppError
      ? { code: error.code, message: error.message }
      : { code: 'UNKNOWN', message: 'Unexpected startup failure' };

  console.error(
    JSON.stringify({
      level: 'error',
      component: 'server',
      message: 'Server startup failed',
      error: safeError,
    }),
  );
  process.exit(1);
});
