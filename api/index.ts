import { createVercelHandler } from '../src/serverless.js';

// Vercel reuses warm instances, so keep the Express app and Mongo pool at
// module scope. createVercelHandler() is safe to call before MongoDB connects;
// each invocation awaits connectDatabase() before reaching DB-backed routes.
export default createVercelHandler();
