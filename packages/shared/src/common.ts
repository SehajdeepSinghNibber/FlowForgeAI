import { z } from 'zod';

export const objectIdSchema = z.string().regex(/^[a-f0-9]{24}$/, 'must be a valid id');

export const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254));

/** Cursor pagination query (`?limit=&cursor=`); the cursor is the last item's id. */
export const paginationQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: objectIdSchema.optional(),
});

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
