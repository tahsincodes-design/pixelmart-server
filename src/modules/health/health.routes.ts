import { Router } from 'express';
import { getHealth, getReadiness } from './health.controller.js';

export const healthRouter: Router = Router();

healthRouter.get('/', getHealth);

export const readinessRouter: Router = Router();

readinessRouter.get('/', getReadiness);
