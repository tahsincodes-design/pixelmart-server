import type { Response } from 'express';

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface PaginatedResult<T> {
  data: T[];
  meta: PaginationMeta;
}

export function buildPaginationMeta(page: number, limit: number, total: number): PaginationMeta {
  return {
    page,
    limit,
    total,
    totalPages: total === 0 ? 0 : Math.ceil(total / limit),
  };
}

export function emptyPage<T>(page: number, limit: number): PaginatedResult<T> {
  return {
    data: [],
    meta: buildPaginationMeta(page, limit, 0),
  };
}

/** Public API responses default to no shared caching (architecture §9.1). */
export function setNoStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
}

export function serializeDate(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return date.toISOString();
}
