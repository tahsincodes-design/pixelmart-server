import { createApp } from './app.js';
import { env } from './config/env.js';

const app = createApp();

const server = app.listen(env.port, () => {
  console.log(`pixelmart-server listening on port ${env.port} (${env.nodeEnv})`);
});

const SHUTDOWN_TIMEOUT_MS = 10_000;
let shuttingDown = false;

function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received; shutting down pixelmart-server`);

  server.close((error) => {
    if (error) {
      console.error('Error while closing HTTP server', error);
      process.exit(1);
    }
    process.exit(0);
  });

  // Do not hang forever on stuck connections.
  setTimeout(() => {
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
