import { z } from 'zod';

export const orderIdParamsSchema = z.strictObject({
  id: z.string().regex(/^[a-f\d]{24}$/i),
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

export type OrderStatusView = z.infer<typeof orderStatusSchema>;
