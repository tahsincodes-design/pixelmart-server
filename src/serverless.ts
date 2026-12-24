import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Express } from 'express';
import { createApp } from './app.js';
import { connectDatabase } from './db/mongo.js';

const LIVENESS_PATHS = new Set(['/healthz', '/healthz/']);

export interface VercelHandlerDependencies {
  app?: Express;
  connectDatabase?: () => Promise<unknown>;
}

/**
 * Builds the Vercel serverless handler around the existing Express app.
 * The app is created once at module scope so warm invocations reuse it, while
 * the MongoDB connection is ensured before any database-dependent route or
 * Better Auth handler runs. /healthz remains available without MongoDB.
 */
export function createVercelHandler(
  dependencies: VercelHandlerDependencies = {},
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const app = dependencies.app ?? createApp();
  const ensureDatabase = dependencies.connectDatabase ?? connectDatabase;

  return async function handler(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const pathname = new URL(request.url ?? '/', 'http://vercel.local').pathname;
    if (LIVENESS_PATHS.has(pathname)) {
      app(request, response);
      return;
    }

    try {
      await ensureDatabase();
    } catch {
      if (response.headersSent) {
        response.destroy();
        return;
      }

      response.statusCode = 503;
      response.setHeader('content-type', 'application/json; charset=utf-8');
      response.setHeader('cache-control', 'no-store');
      response.end(
        JSON.stringify({
          error: {
            code: 'SERVICE_UNAVAILABLE',
            message: 'Database is unavailable.',
          },
        }),
      );
      return;
    }

    app(request, response);
  };
}
