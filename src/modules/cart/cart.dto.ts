import { z } from 'zod';
import { publicProductCardSchema } from '../catalog/catalog.dto.js';

export const cartItemSchema = z.strictObject({
  productId: z.string(),
  quantity: z.literal(1),
  addedAt: z.string(),
  product: publicProductCardSchema.nullable(),
  purchasable: z.boolean(),
  owned: z.boolean(),
  unavailableReason: z.enum(['unavailable', 'already_owned']).optional(),
});

export const cartSchema = z.strictObject({
  items: z.array(cartItemSchema),
  itemCount: z.number().int().min(0),
  subtotalMinor: z.number().int().min(0),
  currency: z.string(),
  updatedAt: z.string().nullable(),
});

export type CartItem = z.infer<typeof cartItemSchema>;
export type Cart = z.infer<typeof cartSchema>;
