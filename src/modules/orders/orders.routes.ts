import { Router, type RequestHandler } from 'express';
import { ObjectId, type Db } from 'mongodb';
import type Stripe from 'stripe';
import { getDatabase } from '../../db/mongo.js';
import { validateRequest, validated } from '../../middleware/validate.js';
import { AppError } from '../../shared/errors.js';
import { setNoStore } from '../../shared/http.js';
import { verifyBuyer, verifyToken } from '../auth/middleware.js';
import { reconcileOrderPayment } from '../payments/payments.reconciliation.js';
import {
  orderIdParamsSchema,
  orderListQuerySchema,
  orderReconcileBodySchema,
} from './orders.dto.js';
import type { OrderListQuery, OrderReconcileBody } from './orders.dto.js';
import { getOrder, getOrderStatus, listOrders } from './orders.service.js';

export interface OrdersRouterDependencies {
  getDatabase?: () => Db;
  authenticate?: RequestHandler;
  authorizeBuyer?: RequestHandler;
  stripe?: Pick<Stripe, 'checkout'>;
  now?: () => Date;
}

export function createOrdersRouter(
  dependencies: OrdersRouterDependencies = {},
): Router {
  const router = Router();
  const resolveDatabase = dependencies.getDatabase ?? getDatabase;
  router.use(
    dependencies.authenticate ?? verifyToken(),
    dependencies.authorizeBuyer ?? verifyBuyer,
  );
  router.get(
    '/',
    validateRequest({ query: orderListQuerySchema }),
    async (req, res, next) => {
      try {
        const userId = req.principal?.userId;
        if (userId === undefined || !ObjectId.isValid(userId)) {
          throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
        }
        const result = await listOrders(
          resolveDatabase(),
          new ObjectId(userId),
          validated<OrderListQuery>(req, 'query'),
        );
        setNoStore(res);
        res.status(200).json({ data: result.data, meta: result.meta });
      } catch (error) {
        next(error);
      }
    },
  );
  router.get(
    '/:id',
    validateRequest({ params: orderIdParamsSchema }),
    async (req, res, next) => {
      try {
        const userId = req.principal?.userId;
        const orderId = req.params.id;
        if (
          userId === undefined ||
          !ObjectId.isValid(userId) ||
          typeof orderId !== 'string'
        ) {
          throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
        }
        const order = await getOrder(
          resolveDatabase(),
          new ObjectId(userId),
          new ObjectId(orderId),
        );
        setNoStore(res);
        res.status(200).json({ data: order });
      } catch (error) {
        next(error);
      }
    },
  );
  router.get(
    '/:id/payment-status',
    validateRequest({ params: orderIdParamsSchema }),
    async (req, res, next) => {
      try {
        const userId = req.principal?.userId;
        const orderId = req.params.id;
        if (
          userId === undefined ||
          !ObjectId.isValid(userId) ||
          typeof orderId !== 'string'
        ) {
          throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
        }
        const order = await getOrderStatus(
          resolveDatabase(),
          new ObjectId(userId),
          new ObjectId(orderId),
        );
        setNoStore(res);
        res.status(200).json({ data: order });
      } catch (error) {
        next(error);
      }
    },
  );
  router.post(
    '/:id/reconcile',
    validateRequest({ params: orderIdParamsSchema, body: orderReconcileBodySchema }),
    async (req, res, next) => {
      try {
        const userId = req.principal?.userId;
        const orderId = req.params.id;
        if (
          userId === undefined ||
          !ObjectId.isValid(userId) ||
          typeof orderId !== 'string'
        ) {
          throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
        }
        const body = validated<OrderReconcileBody>(req, 'body');
        const db = resolveDatabase();
        const buyerObjectId = new ObjectId(userId);
        await reconcileOrderPayment(
          db,
          buyerObjectId,
          new ObjectId(orderId),
          body.sessionId === undefined ? {} : { sessionId: body.sessionId },
          {
            ...(dependencies.stripe === undefined ? {} : { stripe: dependencies.stripe }),
            ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
          },
        );
        const order = await getOrderStatus(db, buyerObjectId, new ObjectId(orderId));
        setNoStore(res);
        res.status(200).json({ data: order });
      } catch (error) {
        next(error);
      }
    },
  );
  return router;
}
