import { Router } from 'express';

/**
 * Versioned REST API router mounted at /api/v1.
 * Operational probes live outside this router at GET /healthz and GET /readyz.
 */
export const apiV1Router: Router = Router();
