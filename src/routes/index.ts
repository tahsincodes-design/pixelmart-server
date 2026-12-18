import { Router } from 'express';
import { healthRouter } from '../modules/health/health.routes.js';

/** Versioned REST API router mounted at /api/v1. */
export const apiV1Router: Router = Router();

apiV1Router.use('/health', healthRouter);
