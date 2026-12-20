import { z } from 'zod';

export const downloadProductIdParamsSchema = z.strictObject({
  productId: z.string().regex(/^[a-f\d]{24}$/i),
});
