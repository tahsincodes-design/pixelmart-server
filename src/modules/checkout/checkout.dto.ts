import { z } from 'zod';

export const checkoutSessionSchema = z.strictObject({
  orderId: z.string(),
  orderNumber: z.string(),
  status: z.literal('pending'),
  amountMinor: z.number().int().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  checkoutUrl: z.string().url(),
  expiresAt: z.string().datetime(),
});

export type CheckoutSession = z.infer<typeof checkoutSessionSchema>;

export interface OrderItemSnapshot {
  _id: string;
  productId: string;
  productSlug: string;
  productVersion: number;
  sellerId: string;
  sellerStoreName: string;
  categoryId: string;
  categoryName: string;
  categorySlug: string;
  title: string;
  unitPriceMinor: number;
  currency: string;
  quantity: 1;
  lineTotalMinor: number;
}

export interface CheckoutRequestItem {
  productId: string;
  quantity: 1;
}
