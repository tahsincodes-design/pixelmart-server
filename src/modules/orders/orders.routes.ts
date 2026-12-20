import { Router, type RequestHandler } from 'express';
import { ObjectId, type Db } from 'mongodb';
import { getDatabase } from '../../db/mongo.js';
import { validateRequest } from '../../middleware/validate.js';
import { AppError } from '../../shared/errors.js';
import { verifyBuyer, verifyToken } from '../auth/middleware.js';
import { orderIdParamsSchema } from './orders.dto.js';
import { getOrderStatus } from './orders.service.js';

export interface OrdersRouterDependencies {
  getDatabase?: () => Db;
  authenticate?: RequestHandler;
  authorizeBuyer?: RequestHandler;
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
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json({ data: order });
      } catch (error) {
        next(error);
      }
    },
  );
  return router;
}
