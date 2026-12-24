import { z } from 'zod';
import { objectIdSchema } from '../../shared/validation.js';

export const checkoutBodySchema = z.strictObject({
  source: z.enum(['cart', 'direct']).default('cart'),
  items: z
    .array(
      z.strictObject({
        productId: objectIdSchema,
        quantity: z.literal(1),
      }),
    )
    .min(1)
    .max(50)
    .superRefine((items, ctx) => {
      const seen = new Set<string>();
      for (const [index, item] of items.entries()) {
        const id = item.productId.toLowerCase();
        if (seen.has(id)) {
          ctx.addIssue({
            code: 'custom',
            path: [index, 'productId'],
            message: 'A product may appear only once.',
          });
        }
        seen.add(id);
      }
    }),
});

export const idempotencyKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]{16,128}$/);

export type CheckoutBody = z.infer<typeof checkoutBodySchema>;
