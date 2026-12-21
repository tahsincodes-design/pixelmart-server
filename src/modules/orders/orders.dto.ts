import { z } from 'zod';
import { paginationQueryShape } from '../../shared/validation.js';

export const orderIdParamsSchema = z.strictObject({
  id: z.string().regex(/^[a-f\d]{24}$/i),
});

export const orderListQuerySchema = z.strictObject({
  status: z.enum(['pending', 'paid', 'failed', 'expired']).optional(),
  ...paginationQueryShape(10),
});

export const orderReconcileBodySchema = z.strictObject({
  sessionId: z.string().regex(/^cs_[A-Za-z0-9_]+$/).optional(),
});

export const orderItemSnapshotSchema = z.strictObject({
  productId: z.string().regex(/^[a-f\d]{24}$/i),
  productSlug: z.string(),
  title: z.string(),
  quantity: z.number().int().positive(),
  unitPriceMinor: z.number().int().nonnegative(),
  lineTotalMinor: z.number().int().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  downloadAvailable: z.boolean(),
});

export const orderSchema = z.strictObject({
  orderId: z.string(),
  orderNumber: z.string(),
  status: z.enum(['pending', 'paid', 'failed', 'expired']),
  paymentStatus: z.enum(['pending', 'paid', 'failed', 'expired']).nullable(),
  fulfillmentStatus: z.enum(['pending', 'fulfilled']),
  fulfilled: z.boolean(),
  items: z.array(orderItemSnapshotSchema),
  subtotalMinor: z.number().int().nonnegative(),
  totalMinor: z.number().int().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  createdAt: z.string().datetime(),
  paidAt: z.string().datetime().nullable(),
});

export const orderStatusSchema = z.strictObject({
  orderId: z.string(),
  orderNumber: z.string(),
  status: z.enum(['pending', 'paid', 'failed', 'expired']),
  paymentStatus: z.enum(['pending', 'paid', 'failed', 'expired']).nullable(),
  fulfillmentStatus: z.enum(['pending', 'fulfilled']),
  fulfilled: z.boolean(),
  amountMinor: z.number().int().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  paidAt: z.string().datetime().nullable(),
});

export type OrderListQuery = z.infer<typeof orderListQuerySchema>;
export type OrderReconcileBody = z.infer<typeof orderReconcileBodySchema>;
export type OrderView = z.infer<typeof orderSchema>;
export type OrderStatusView = z.infer<typeof orderStatusSchema>;
