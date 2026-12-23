import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp } from '../src/app.js';
import { connectDatabase } from '../src/db/mongo.js';

// Vercel reuses warm instances, so keep the Express app and Mongo pool at
// module scope while ensuring each invocation can reconnect after a cold start.
const app = createApp();

export default async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const pathname = new URL(request.url ?? '/', 'http://vercel.local').pathname;
  if (pathname === '/healthz') {
    app(request, response);
    return;
  }

  try {
    await connectDatabase();
    app(request, response);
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
  }
}
