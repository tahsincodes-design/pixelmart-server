import { Router } from 'express';
import {
  createReadinessHandler,
  getHealth,
  type ReadinessProbe,
} from './health.controller.js';

/** Liveness probe mounted at /healthz, outside the versioned API. */
export const healthzRouter: Router = Router();

healthzRouter.get('/', getHealth);

/** Readiness probe mounted at /readyz; the probe is injectable for tests. */
export function createReadinessRouter(checkDatabase?: ReadinessProbe): Router {
  const router = Router();
  router.get('/', createReadinessHandler(checkDatabase));
  return router;
}

export const readinessRouter: Router = createReadinessRouter();
