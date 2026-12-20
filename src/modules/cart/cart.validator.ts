import { z } from 'zod';
import { objectIdSchema } from '../../shared/validation.js';

export const cartProductIdParamsSchema = z.strictObject({
  productId: objectIdSchema,
});

export const addCartItemBodySchema = z.strictObject({
  quantity: z.literal(1),
});

export const emptyCartBodySchema = z.strictObject({});

export type CartProductIdParams = z.infer<typeof cartProductIdParamsSchema>;
export type AddCartItemBody = z.infer<typeof addCartItemBodySchema>;
