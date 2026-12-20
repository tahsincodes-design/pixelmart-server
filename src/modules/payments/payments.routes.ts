import express, { Router } from 'express';
import Stripe from 'stripe';
import type { Db } from 'mongodb';
import { env } from '../../config/env.js';
import { getDatabase } from '../../db/mongo.js';
import { setNoStore } from '../../shared/http.js';
import { AppError } from '../../shared/errors.js';
import { createPaymentWebhookService } from './payments.service.js';

export interface PaymentWebhookRouterDependencies {
  getDatabase?: () => Db;
  stripe?: Pick<Stripe, 'webhooks'>;
  webhookSecret?: string;
}

export function createPaymentWebhookRouter(
  dependencies: PaymentWebhookRouterDependencies = {},
): Router {
  const router = Router();
  const resolveDatabase = dependencies.getDatabase ?? getDatabase;

  router.post(
    '/webhook',
    express.raw({ type: 'application/json', limit: '1mb' }),
    async (req, res, next) => {
      try {
        const stripe =
          dependencies.stripe ??
          (env.stripeSecretKey === undefined
            ? undefined
            : new Stripe(env.stripeSecretKey));
        const service = createPaymentWebhookService(resolveDatabase(), {
          ...(stripe === undefined ? {} : { stripe }),
          ...(dependencies.webhookSecret === undefined
            ? {}
            : { webhookSecret: dependencies.webhookSecret }),
        });
        const result = await service.process(
          Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
          req.get('Stripe-Signature'),
          req.requestId,
        );
        setNoStore(res);
        res.status(200).json({ data: result });
      } catch (error) {
        if (
          error instanceof AppError &&
          error.code === 'INVALID_SIGNATURE'
        ) {
          setNoStore(res);
        }
        next(error);
      }
    },
  );
  return router;
}
