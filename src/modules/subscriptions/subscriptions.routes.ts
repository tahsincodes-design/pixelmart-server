import { ObjectId, type Db } from 'mongodb';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { validateRequest, validated } from '../../middleware/validate.js';
import { verifySeller, verifyToken } from '../auth/middleware.js';
import { setNoStore } from '../../shared/http.js';
import type { PaidSellerPlan } from './plans.js';
import {
  createSubscriptionsService,
  type SubscriptionsServiceDependencies,
} from './subscriptions.service.js';

const checkoutBody = z.strictObject({ plan: z.enum(['pro', 'premium']) });
const confirmBody = z.strictObject({
  sessionId: z.string().regex(/^cs_[A-Za-z0-9_]+$/).optional(),
});

export interface SubscriptionsRouterDependencies
  extends SubscriptionsServiceDependencies {
  authenticate?: RequestHandler;
  authorizeSeller?: RequestHandler;
}

export function createSubscriptionsRouter(
  getDb: () => Db,
  dependencies: SubscriptionsRouterDependencies = {},
): Router {
  const router = Router();
  const authenticate = dependencies.authenticate ?? verifyToken();
  const authorizeSeller = dependencies.authorizeSeller ?? verifySeller;
  const serviceDependencies: SubscriptionsServiceDependencies = {
    ...(dependencies.stripe === undefined
      ? {}
      : { stripe: dependencies.stripe }),
    ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
    ...(dependencies.plans === undefined ? {} : { plans: dependencies.plans }),
    ...(dependencies.successUrl === undefined
      ? {}
      : { successUrl: dependencies.successUrl }),
    ...(dependencies.cancelUrl === undefined
      ? {}
      : { cancelUrl: dependencies.cancelUrl }),
  };
  const service = () =>
    createSubscriptionsService(getDb(), serviceDependencies);

  router.use(authenticate, authorizeSeller);

  router.get('/me', async (req, res, next) => {
    try {
      setNoStore(res);
      const sellerId = new ObjectId(req.principal!.userId);
      const overview = await service().getOverview(sellerId);
      res.json({ data: overview });
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/confirm',
    validateRequest({ body: confirmBody }),
    async (req, res, next) => {
      try {
        setNoStore(res);
        const sellerId = new ObjectId(req.principal!.userId);
        const input = validated<z.infer<typeof confirmBody>>(req, 'body');
        const overview = await service().confirm(sellerId, input.sessionId);
        res.json({ data: overview });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/checkout',
    validateRequest({ body: checkoutBody }),
    async (req, res, next) => {
      try {
        setNoStore(res);
        const sellerId = new ObjectId(req.principal!.userId);
        const { plan } = validated<z.infer<typeof checkoutBody>>(req, 'body');
        const result = await service().createCheckout(
          sellerId,
          plan as PaidSellerPlan,
        );
        res.status(201).json({ data: result });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post('/cancel', async (req, res, next) => {
    try {
      setNoStore(res);
      const sellerId = new ObjectId(req.principal!.userId);
      const result = await service().cancel(sellerId);
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
